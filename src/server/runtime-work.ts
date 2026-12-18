import { PendingWork } from "./shutdown.js";

// ShelfBridge routes and integrations share module-level services.
export const runtimeWork = new PendingWork();
