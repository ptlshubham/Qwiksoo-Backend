import { Router } from "express";
import sessionApi from "./session/session-api";

/** /auth - sign-in, refresh, sign-out, current user. */
const router = Router();

router.use("/", sessionApi);

export default router;
