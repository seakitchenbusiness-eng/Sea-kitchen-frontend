/* Web Push handlers for SeaKitchen alerts, imported by the generated service worker.
   Foreground alerts are briefly shown silently; campaign notifications remain visible. */
importScripts("/push-lifecycle.js");
const isStoreNotification = data => data.kind === "store-open" || data.kind === "store-close" || data.kind === "order-pause";
const storeMessage = data => ({
  type: data.kind === "store-open" ? "opening-push" : "store-push",
  kind: data.kind, eventId: data.eventId, title: data.title, body: data.body, url: data.url
});

/* Notes received while the app is closed wait in Cache Storage (shared with the page); the app drains them on start. */
async function stashNote(note) {
  try {
    if (!note.title) return;
    const cache = await caches.open("sk-pending-notes");
    await cache.put(new Request("/__pending-note/" + encodeURIComponent(note.kind + ":" + note.eventId)),
      new Response(JSON.stringify({ ...note, at: Date.now() }), { headers: { "content-type": "application/json" } }));
  } catch { /* the notification itself is still shown */ }
}

function notificationOptions(data, focused) {
  return {
    body: data.body || "Open the app.",
    tag: data.tag || data.alertId || "seakitchen-alert",
    renotify: true,
    requireInteraction: !focused,
    silent: focused,
    vibrate: focused ? undefined : [400, 150, 400, 150, 800],
    icon: "/seakitchen-mark.png", badge: "/seakitchen-mark.png",
    ...(data.kind === "campaign" && typeof data.image === "string" && /^https:\/\/[^/?#\s@]+(?:[/?][^\s#]*)?$/.test(data.image)
      ? { image: data.image } : {}),
    data: {
      url: data.url || "/", alertId: data.alertId || null,
      ...(data.kind === "campaign" ? { kind: data.kind } : {}),
      refreshGpsOnClick: data.refreshGpsOnClick === true,
      activationEventId: data.activationEventId || null,
      ...(data.lifecycle ? { lifecycle: data.lifecycle } : {}),
      ...(isStoreNotification(data) ? {
        kind: data.kind, eventId: data.eventId, title: data.title, body: data.body
      } : {})
    }
  };
}

self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  event.waitUntil((async () => {
    if (data.lifecycle) {
      let duplicate = false;
      try {
        duplicate = !await self.SeaKitchenPushLifecycle.receive(data.lifecycle);
      } catch (error) { console.error("Push lifecycle receipt could not be persisted:", error.name); }
      if (duplicate) {
        try { await self.SeaKitchenPushLifecycle.flush(); }
        catch (error) { console.error("Push lifecycle retry remains queued:", error.name); }
        return;
      }
    }
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (data.kind === "campaign") {
      const appWindows = windows.filter(w => new URL(w.url).pathname === "/app.html");
      if (data.pushOnly !== true) appWindows.forEach(w => w.postMessage({ type: "campaign-push" }));
      // Keep the offer in the customer's Notification Centre even when the app is closed.
      // A push-only message (for example the admin test notification) is deliberately not kept in the app.
      if (data.pushOnly !== true) {
        await stashNote({ kind: "offer", eventId: data.eventId || data.tag || String(Date.now()), title: data.title, body: data.body, url: data.url });
        appWindows.forEach(w => w.postMessage({ type: "notes-pending" }));
      }
    } else {
      if (isStoreNotification(data)) await stashNote({ kind: data.kind, eventId: data.eventId || data.tag || String(Date.now()), title: data.title, body: data.body, url: data.url });
      windows.forEach(w => w.postMessage(isStoreNotification(data)
        ? storeMessage(data)
        : { type: "alert-push", alertId: data.alertId || null }));
    }
    const storePath = isStoreNotification(data) ? new URL(data.url || "/app.html", self.location.origin).pathname : null;
    // A focused admin/rider tab must not silence a customer's store notification.
    const focused = data.kind !== "campaign" && windows.some(w => w.visibilityState === "visible" && w.focused
      && (storePath === null || new URL(w.url).pathname === storePath));
    let displayFailure, displayFailed = false;
    const options = notificationOptions(data, focused);
    try { await self.registration.showNotification(data.title || "SeaKitchen", options); }
    catch (error) {
      if (options.image) {
        console.error("Push banner display failed; retrying without the image:", error.name);
        const { image, ...textOptions } = options;
        try { await self.registration.showNotification(data.title || "SeaKitchen", textOptions); }
        catch (fallbackError) { displayFailed = true; displayFailure = fallbackError; }
      } else {
        displayFailed = true; displayFailure = error;
      }
    }
    if (data.lifecycle) {
      try {
        await self.SeaKitchenPushLifecycle.record(data.lifecycle, displayFailed ? "display_failed" : "display_succeeded", displayFailure);
      } catch (error) { console.error("Push display result could not be persisted:", error.name); }
    }
    if (data.kind === "store-close" || data.kind === "order-pause") {
      if (displayFailed) console.error("Kitchen notification Display API failed:", data.kind, displayFailure?.name || "UnknownError");
      else console.info("Kitchen notification Display API accepted:", data.kind);
    }
    if (focused && !displayFailed) {
      setTimeout(async () => {
        const open = await self.registration.getNotifications({ tag: data.tag || data.alertId || "seakitchen-alert" });
        open.forEach(n => n.close());
      }, 1500);
    }
    if (data.lifecycle) {
      try { await self.SeaKitchenPushLifecycle.flush(); }
      catch (error) { console.error("Push lifecycle flush failed:", error.name); }
    }
    if (displayFailed) throw displayFailure;
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const data = event.notification.data || {};
  const destination = new URL(data.url || "/", self.location.origin);
  const url = destination.origin === self.location.origin ? destination.href : self.location.origin + "/";
  event.waitUntil((async () => {
    if (data.lifecycle) {
      try { await self.SeaKitchenPushLifecycle.record(data.lifecycle, "clicked"); }
      catch (error) { console.error("Push click could not be persisted:", error.name); }
    }
    try {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = windows.find(w => new URL(w.url).pathname === new URL(url).pathname);
      if (existing) {
        if (data.kind === "campaign") {
          const navigated = await existing.navigate(url);
          if (navigated) await navigated.focus();
          else await self.clients.openWindow(url);
        } else if (isStoreNotification(data)) {
          await existing.focus();
          existing.postMessage({ ...storeMessage(data), navigate: true });
        } else {
          await existing.focus();
          existing.postMessage({
            type: "alert-push", alertId: data.alertId || null,
            refreshGpsOnClick: data.refreshGpsOnClick === true,
            activationEventId: data.activationEventId || null
          });
        }
        return;
      }
      await self.clients.openWindow(url);
    } finally {
      if (data.lifecycle) {
        try { await self.SeaKitchenPushLifecycle.flush(); }
        catch (error) { console.error("Push click acknowledgement remains queued:", error.name); }
      }
    }
  })());
});
