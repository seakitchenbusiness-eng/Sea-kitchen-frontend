/* Durable telemetry only: this outbox never displays or resends a notification. */
(() => {
  const SYNC_TAG = "seakitchen-push-lifecycle";
  const STAGES = ["worker_received", "display_succeeded", "display_failed", "clicked"];
  const expectedSyncRetries = new WeakSet();
  let database, flushing;

  function openDatabase() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open("seakitchen-push-lifecycle", 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore("submissions", { keyPath: "id" });
        store.createIndex("due_at", "due_at");
        store.createIndex("expiresAt", "expiresAt");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { database = null; reject(request.error); };
      request.onblocked = () => console.warn("Push lifecycle storage upgrade is blocked.");
    });
    return database;
  }

  async function transaction(mode, action) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("submissions", mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(tx.error || new Error("Push lifecycle storage failed."));
      action(tx.objectStore("submissions"), value => { result = value; });
    });
  }

  function change(id, update) {
    return transaction("readwrite", (store, result) => {
      const request = store.get(id);
      request.onsuccess = () => {
        const next = update(request.result);
        if (next.row) store.put(next.row);
        result(next.value);
      };
    });
  }

  function validate(tracking) {
    if (!tracking || !/^[a-f0-9-]{36}$/.test(tracking.submissionId) || !/^[a-f0-9-]{36}$/.test(tracking.requestId) ||
        !/^[a-f0-9]{64}$/.test(tracking.token) || !Number.isSafeInteger(tracking.expiresAt))
      throw new Error("Invalid Push lifecycle capability.");
    const url = new URL(tracking.url);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
        url.username || url.password || url.search || url.hash || url.pathname !== "/api/v1/push/lifecycle/ack")
      throw new Error("Invalid Push lifecycle acknowledgement URL.");
  }

  function rowFor(tracking) {
    return { id: tracking.submissionId, tracking, expiresAt: tracking.expiresAt, events: {}, reported: [], attempts: 0 };
  }

  async function schedule() {
    if (self.registration.sync) {
      try { await self.registration.sync.register(SYNC_TAG); }
      catch (error) { console.warn("Push lifecycle background sync unavailable:", error.name); }
    }
  }

  async function receive(tracking) {
    validate(tracking);
    const claimed = await change(tracking.submissionId, row => {
      if (row) return { value: false };
      row = rowFor(tracking);
      row.events.worker_received = { stage: "worker_received", occurredAt: new Date().toISOString() };
      row.due_at = Date.now();
      return { row, value: true };
    });
    await schedule();
    return claimed;
  }

  async function record(tracking, stage, failure) {
    validate(tracking);
    if (!STAGES.includes(stage)) throw new Error("Invalid Push lifecycle stage.");
    await change(tracking.submissionId, current => {
      const row = current || rowFor(tracking);
      if (row.reported.includes(stage) || row.events[stage]) return {};
      if (stage.startsWith("display_") && [...row.reported, ...Object.keys(row.events)].some(s => s.startsWith("display_"))) return {};
      const event = { stage, occurredAt: new Date().toISOString() };
      if (stage === "display_failed") event.errorCode =
        ["NotAllowedError", "AbortError", "TypeError", "InvalidStateError", "UnknownError"].includes(failure?.name) ? failure.name : "OtherError";
      row.events[stage] = event;
      row.due_at = Date.now();
      return { row };
    });
    await schedule();
  }

  async function pending(force) {
    return transaction("readonly", (store, result) => {
      const request = store.index("due_at").getAll(IDBKeyRange.upperBound(force ? Number.MAX_SAFE_INTEGER : Date.now()), 20);
      request.onsuccess = () => result(request.result);
    });
  }

  async function prune() {
    return transaction("readwrite", store => {
      const request = store.index("expiresAt").openCursor(IDBKeyRange.upperBound(Date.now()));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
      };
    });
  }

  async function drain(force) {
    await prune();
    for (const row of await pending(force)) {
      for (const event of Object.values(row.events)) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        let response;
        try {
          response = await fetch(row.tracking.url, {
            method: "POST", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${row.tracking.token}` },
            body: JSON.stringify({ submissionId: row.id, requestId: row.tracking.requestId,
              expiresAt: row.tracking.expiresAt, ...event }), signal: controller.signal
          });
          if (!response.ok && ![400, 401, 403, 410].includes(response.status))
            throw new Error(`Push acknowledgement HTTP ${response.status}`);
        } catch (error) {
          const failure = { stage: event.stage, httpStatus: response?.status || null, errorName: error.name || "Error" };
          console.warn("Push lifecycle acknowledgement queued for retry:", failure);
          await change(row.id, current => {
            if (!current) return {};
            current.attempts++;
            current.last_failure = failure;
            current.due_at = Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(current.attempts, 7));
            return { row: current };
          });
          break;
        } finally { clearTimeout(timeout); }
        if (!response) continue;
        if (!response.ok) console.warn("Push lifecycle acknowledgement rejected:", response.status);
        await change(row.id, current => {
          if (!current) return {};
          delete current.events[event.stage];
          current.reported = [...new Set([...current.reported, event.stage])];
          delete current.last_failure;
          current.due_at = Object.keys(current.events).length ? Date.now() : undefined;
          return { row: current };
        });
      }
    }
    return (await pending(true)).length > 0;
  }

  function flush(force = false) {
    if (!flushing) flushing = drain(force).finally(() => { flushing = null; });
    return flushing;
  }

  self.SeaKitchenPushLifecycle = { receive, record, flush };
  self.addEventListener("sync", event => {
    if (event.tag === SYNC_TAG) event.waitUntil(flush(true).then(pending => {
      if (pending) {
        const retry = new Error("Acknowledgements remain queued; Background Sync retry requested without resending notifications. Check the preceding HTTP/network warning.");
        retry.name = "PushAcknowledgementRetry";
        expectedSyncRetries.add(retry);
        throw retry;
      }
    }));
  });
  self.addEventListener("unhandledrejection", event => {
    if (!expectedSyncRetries.has(event.reason)) return;
    // Keep waitUntil rejected for retries, but report only this expected condition as a warning.
    event.preventDefault();
    console.warn("Push lifecycle background retry pending:", event.reason.message);
  });
  self.addEventListener("message", event => {
    if (event.data?.type === "push-lifecycle-flush")
      event.waitUntil(flush().then(pending => pending && schedule()).catch(error => console.error("Push lifecycle flush failed:", error.name)));
  });
})();
