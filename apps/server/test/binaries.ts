import { fileURLToPath } from "node:url";

// npm install puts the database programs here. Without this, starting from another folder downloads them again.
const cache = fileURLToPath(new URL("../../../node_modules/.cache", import.meta.url));
process.env.MONGOMS_DOWNLOAD_DIR ??= `${cache}/mongodb-memory-server`;
process.env.REDISMS_DOWNLOAD_DIR ??= `${cache}/redis-memory-server/redis-binaries`;
