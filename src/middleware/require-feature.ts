import type { NextFunction, Request, Response } from "express";

export function requireFeature(flag: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.tenant) {
      res
        .status(500)
        .json({ error: "Tenant context missing before feature check" });
      return;
    }

    if (req.tenant.featureFlags[flag] !== true) {
      res
        .status(403)
        .json({ error: `Feature "${flag}" is not enabled for this tenant` });
      return;
    }

    next();
  };
}
