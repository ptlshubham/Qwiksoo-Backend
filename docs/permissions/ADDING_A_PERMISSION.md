# Adding a permission

A permission name that is not in the database **denies everyone**. The server logs it once as an
error, but the user only sees 403. So a new name must be seeded in every environment **before**
the code that checks it is deployed there.

## 1. Where names come from

One file: `src/db/seed-data/permissions.json`.

```json
{ "name": "team.users.create_update", "description": "Add people and change their details, role or active status" }
```

- **Shape:** `<module>.<resource>.<action>`, lowercase, underscores. `check:permission-names`
  rejects anything else.
- **Actions:** use the existing set before inventing one - `view`, `create_update`, `delete`.
  Add `approve`, `assign`, `export` and the like when a screen really has that action. Do not
  split `create_update` into `create` + `update` because it looked wrong: roles are granted by
  these names, and a split leaves every existing role without the new half.
- **Description:** what the person can do, in words an admin choosing a role understands.

## 2. Use it

```ts
router.post("/", requirePermission("team.users.create_update"), ...);
router.get("/options", requireAnyPermission(["invoices.list.view", "quotes.list.view"]), ...);
```

- Always after `authMiddleware` (SECURITY_RULES.md §1).
- **String literals only.** `check:permission-names` reads them from the source; a variable fails
  the build because it cannot be checked.
- An endpoint called by more than one screen takes `requireAnyPermission` with every one of those
  screens' permissions (SECURITY_RULES.md §5).
- The portal reads the user's granted names from `GET /auth/me` → `data.permissions`. That list is
  built by the same function that enforces them, so menus and the server agree.

## 3. Check, then ship

```bash
npm run check:permission-names   # every name used in src/ is in permissions.json
```

## 4. Getting it into each environment

`npm run db:seed` upserts every entry in `permissions.json`. It is idempotent: it adds new names,
refreshes descriptions, and changes nothing else.

| Environment | How |
|---|---|
| Local | `npm run db:seed` |
| Staging / production | run `npm run db:seed` (with that environment's `DATABASE_URL`) **before** deploying the code that checks the new name. |

Put the step in the PR description under "Manual deploy steps".

The owner role (`role.isOwner`) holds every permission automatically. Every other role must be
granted the new name, or nobody but owners can use the feature. Say in the PR who should get it.

## 5. Renaming or removing a permission

`db:seed` never deletes. A name removed from the JSON stays in the database, still granted.

To rename:

1. Add the new name to `permissions.json` and seed it.
2. Write a Prisma migration (`npm run prisma:migrate -- --name rename_permission_x`, then edit the
   SQL) that copies every `role_permission` and `user_permission_override` row from the old
   permission to the new one, then sets the old permission's `isActive = false`.
3. Change every `requirePermission` / `requireAnyPermission` that used the old name, and the
   portal.
4. Remove the old name from `permissions.json` in a later release, once no deployed code checks it.

To remove: the same, without the copy - set `isActive = false` in a migration. An inactive
permission denies everyone and disappears from `GET /auth/me`. Deleting the row instead cascades
to every grant that points at it.
