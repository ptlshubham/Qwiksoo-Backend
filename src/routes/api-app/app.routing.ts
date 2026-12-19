import { Router } from "express";
import versionCheckApi from "./version-check/version-check-api";

/** /app - everything the users' mobile app calls. A new feature gets a folder here and one line below. */
const router = Router();

router.use("/version-check", versionCheckApi);

export default router;
