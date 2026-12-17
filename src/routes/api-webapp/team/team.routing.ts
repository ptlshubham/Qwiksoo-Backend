import { Router } from "express";
import usersApi from "./users/users-api";

/** /team - the company's people. */
const router = Router();

router.use("/users", usersApi);

export default router;
