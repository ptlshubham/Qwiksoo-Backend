import { Router } from "express";
import { fileLimiter } from "../../../middleware/rate-limit.middleware";
import { fileTarget } from "../../../services/storage/storage.service";

// Mounted at /files. The one link for every stored file: what fileUrl(key) returns.
const router = Router();

// Public on purpose: <img> tags and the apps can't send a token. Keys are random UUIDs.
router.get("/*key", fileLimiter, async (req, res) => {
  const key = (req.params as { key: string[] }).key.join("/");
  const target = await fileTarget(key);

  if ("redirect" in target) {
    // The browser keeps the redirect for an hour; the signed link it lands on lasts at least that long.
    res.set("Cache-Control", `private, max-age=${target.maxAgeSeconds}`);
    res.redirect(302, target.redirect);
    return;
  }
  // Keys never change, so the browser can keep the file.
  res.sendFile(target.localPath, { maxAge: "1y", immutable: true, dotfiles: "deny" });
});

export default router;
