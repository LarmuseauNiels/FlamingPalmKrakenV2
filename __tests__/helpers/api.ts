import type { Server } from "http";
import type { AddressInfo } from "net";
import express from "express";
import jwt from "jsonwebtoken";
import { ADMIN_ID, JWT_SECRET } from "./env";
import { registerApiEndPoints } from "../../modules/ApiFunctions/Routes";
import { forwardAsyncErrors } from "../../modules/WebApiAsyncErrors";

export function tokenFor(id: string, options: jwt.SignOptions = { expiresIn: "1h" }, claims: object = {}): string {
  return jwt.sign({ id, username: `user${id}`, ...claims }, JWT_SECRET, options);
}
export const adminToken = () => tokenFor(ADMIN_ID);

export interface ApiReply {
  status: number;
  text: string;
  /** The parsed body, or undefined when it isn't JSON. */
  json: any;
  headers: Headers;
}

/** The real route table on a local port, with the same error handling as WebApi.ts. */
export async function startApi() {
  const app = express();
  forwardAsyncErrors(app);
  app.use(express.json());
  registerApiEndPoints(app);
  app.use((_err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(_err);
    res.status(500).send("Something broke!");
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function request(method: string, path: string, token?: string | null, body?: unknown): Promise<ApiReply> {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      // Plain text.
    }
    return { status: res.status, text, json, headers: res.headers };
  }

  return {
    request,
    get: (path: string, token?: string | null) => request("GET", path, token),
    post: (path: string, token?: string | null, body: unknown = {}) => request("POST", path, token, body),
    put: (path: string, token?: string | null, body: unknown = {}) => request("PUT", path, token, body),
    delete: (path: string, token?: string | null, body?: unknown) => request("DELETE", path, token, body),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
export type Api = Awaited<ReturnType<typeof startApi>>;
