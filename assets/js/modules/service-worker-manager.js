export class ServiceWorkerManager {
    constructor() {
        this.init();
    }

    init() {
        if (!('serviceWorker' in navigator)) {
            return;
        }

        globalThis.addEventListener('load', () => {
            navigator.serviceWorker.register('/sw.js').catch((error) => {
                console.error('Service Worker registration failed:', error);
            });
        });
    }
}
