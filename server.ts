import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { HttpError } from "./src/media.ts";
import { createApiRouter } from "./src/routes.ts";
import { seedDemoData } from "./src/store.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");
const STATIC_INDEX = path.join(PUBLIC_DIR, "index.html");

seedDemoData();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

app.use(
  cors({
    origin: true,
    credentials: true,
  })
);
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

app.use(createApiRouter());

app.use("/static", express.static(PUBLIC_DIR));

app.get("/", (_req, res) => {
  res.sendFile(STATIC_INDEX);
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ detail: err.message });
    return;
  }
  const multerErr = err as { code?: string; message?: string } | null;
  if (multerErr?.code === "LIMIT_FILE_SIZE") {
    res.status(400).json({ detail: "Image must be non-empty and at most 5 MB" });
    return;
  }
  console.error("Unhandled error:", err);
  res.status(500).json({ detail: "Internal server error" });
});

app.listen(PORT, HOST, () => {
  console.log(`spareparts-ye server listening on http://${HOST}:${PORT}`);
});
