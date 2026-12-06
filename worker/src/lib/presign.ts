/**
 * R2 S3-compatible presigned URL generation.
 *
 * aws4fetch signs a URL with the server-only R2 credentials. The Worker never
 * proxies book bytes: the browser talks to R2 directly.
 */

import { AwsClient } from "aws4fetch";
import type { Env } from "../types";
import { ApiError } from "./errors";
import { r2BucketName } from "./env";

export interface PresignOptions {
  method: "GET" | "PUT";
  key: string;
  /** Signature lifetime in seconds (max 604800). */
  expiresIn: number;
  contentType?: string;
  responseContentType?: string;
  responseContentDisposition?: string;
}

function encodeKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

export async function presignR2(env: Env, options: PresignOptions): Promise<string> {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new ApiError(
      500,
      "STORAGE_NOT_CONFIGURED",
      "R2 presigning credentials are not configured.",
    );
  }

  const bucket = r2BucketName(env);
  const client = new AwsClient({
    accessKeyId,
    secretAccessKey,
    service: "s3",
    region: "auto",
  });

  const url = new URL(
    `https://${accountId}.r2.cloudflarestorage.com/${encodeURIComponent(bucket)}/${encodeKey(options.key)}`,
  );
  url.searchParams.set("X-Amz-Expires", String(Math.min(options.expiresIn, 604_800)));

  if (options.responseContentType) {
    url.searchParams.set("response-content-type", options.responseContentType);
  }
  if (options.responseContentDisposition) {
    url.searchParams.set(
      "response-content-disposition",
      options.responseContentDisposition,
    );
  }

  const headers: Record<string, string> = {};
  if (options.contentType) headers["Content-Type"] = options.contentType;

  const signed = await client.sign(url.toString(), {
    method: options.method,
    headers,
    aws: { signQuery: true },
  });

  return signed.url;
}
