import { Router } from "express";
import filesApi from "./files-api";

/** /files - stored files (uploads), by key. */
const router = Router();

router.use("/", filesApi);

export default router;
