import "dotenv/config";
import { initDb } from "./db.js";
import { createApp } from "./app.js";
const port = Number(process.env.PORT || 4000);
const app = createApp();
initDb().then(() => {
    app.listen(port, () => {
        console.log(`GoPickle API running on http://localhost:${port}`);
    });
}).catch((err) => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
});
