# Adding a permission

A permission name that is not in the database **denies everyone**: the user only sees 403. So a
new name must be seeded in every environment **before** the code that checks it is deployed there.

## 1. Where names come from

One file: `src/db/seed-data/admin-permissions.json`, grouped by module.

```json
{ "module": "team", "permissions": [{ "name": "team.roles.view", "description": "..." }] }
```

- **Shape:** `<module>.<resource>.<action>`, lowercase, underscores. Each name starts with its
  module. `check:permission-names` rejects anything else.
- **Actions:** `view`, `create_update`, `delete` - the values of the `admin_permission_action`
  enum. A new action (`approve`, `export`, ...) needs a new enum value and `prisma:push`, so add one
  only when a screen really has that action. Do not split `create_update` into `create` + `update` because it looked wrong: roles are granted by
  these names, and a split leaves every existing role without the new half.
- **Description:** what the person can do, in words an admin choosing a role understands.

Add the same name to the portal's `permissions.config.ts` (Qwiksoo-Frontend-App), so the role
editor shows it and menus can check it.

## 2. Use it

```ts
router.post("/roles", requireAdminPermission("team.roles.create_update"), ...);
router.get("/roles", requireAnyAdminPermission(["team.roles.view", "team.employees.view"]), ...);
```

- Always after `platformAuthMiddleware` (SECURITY_RULES.md §1).
- **String literals only.** `check:permission-names` reads them from the source; a variable fails
  the build because it cannot be checked.
- An endpoint called by more than one screen takes `requireAnyAdminPermission` with every one of
  those screens' permissions (SECURITY_RULES.md §5).
- The portal reads the user's granted names from `GET /superAdmin/auth/me` → `data.permissions`.
  That list is built by the same function that enforces them, so menus and the server agree.

## 3. Check, then ship

```bash
npm run check:permission-names   # every name used in src/ is in admin-permissions.json
```

## 4. Getting it into each environment

`npm run db:seed` (or `npm run db:admin`) upserts every entry in `admin-permissions.json`. It is
idempotent: it adds new names, refreshes descriptions, and changes nothing else.

| Environment | How |
|---|---|
| Local | `npm run db:seed`, or **Run seeder** on the portal dashboard |
| Staging / production | run `npm run db:seed` (with that environment's `DATABASE_URL`) **before** deploying the code that checks the new name. |

Put the step in the PR description under "Manual deploy steps".

The locked "Super admin" role holds every admin permission automatically. Every other role must be
granted the new name, or nobody but super admins can use the feature. Say in the PR who should get it.

## 5. Renaming or removing a permission

`db:seed` never deletes. A name removed from the JSON stays in the database, still granted.

To rename:

1. Add the new name to `admin-permissions.json` and seed it.
2. Run a one-off SQL script in every environment that copies every `admin_role_permission` row from
   the old permission to the new one, then sets the old permission's `isActive = false`.
3. Change every `requireAdminPermission` / `requireAnyAdminPermission` that used the old name, and
   the portal's `permissions.config.ts`.
4. Remove the old name from `admin-permissions.json` in the same change. Seeding sets `isActive`
   back to `true` for every name still in the file.

To remove: the same, without the copy. An inactive permission denies everyone and disappears from
`GET /superAdmin/auth/me` once the 5-minute permission cache expires. Deleting the row instead
cascades to every role grant that points at it.
