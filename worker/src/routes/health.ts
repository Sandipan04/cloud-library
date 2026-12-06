/** Public health endpoint. */

import { Hono } from "hono";
import type { AppContext, AppEnv } from "../types";

export async function getHealth(c: AppContext) {
  let d1 = true;
  try {
    await c.env.DB.prepare("SELECT 1").first();
  } catch {
    d1 = false;
  }

  let r2 = true;
  try {
    await c.env.BUCKET.list({ limit: 1 });
  } catch {
    r2 = false;
  }

  return c.json(
    {
      data: {
        status: "ok",
        version: "1.0.0",
        time: new Date().toISOString(),
        d1,
        r2,
      },
    },
    200,
  );
}

export const healthRoutes = new Hono<AppEnv>();
healthRoutes.get("/", getHealth);
