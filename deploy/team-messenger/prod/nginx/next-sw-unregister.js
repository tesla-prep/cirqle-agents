// CIRQLE Messenger moved from /next/ to / on 2026-10-24. A browser that had it at
// /next/ still has a service worker for that address; this version removes it.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
    event.waitUntil(self.registration.unregister());
});
