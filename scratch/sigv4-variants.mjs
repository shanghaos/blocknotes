// 一次性诊断：SigV4 预签名 URL 与最小签名头两种变体
import { createHmac, createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const settings = JSON.parse(readFileSync("E:/workspace/Project/blocknotes/.dev-data/settings.json", "utf8"));
const ak = settings.sync.accessKey;
const sk = settings.sync.secretKey;
const region = settings.sync.region || "cn-south-1";
const host = "192.168.3.233:9900";
const base = `http://${host}`;

const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const sha = (data) => createHash("sha256").update(data).digest("hex");

function derive(region, date) {
  const kDate = hmac(`AWS4${sk}`, date);
  return hmac(hmac(hmac(kDate, region), "s3"), "aws4_request");
}

// A. 预签名 URL（查询串鉴权，只签 host）
{
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const params = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${ak}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", "60"],
    ["X-Amz-SignedHeaders", "host"],
  ];
  const canonicalQuery = params.sort((a, b) => a[0] < b[0] ? -1 : 1).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const canonicalRequest = ["GET", "/blocknotes/", canonicalQuery, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonicalRequest)].join("\n");
  const signature = createHmac("sha256", derive(region, date)).update(stringToSign).digest("hex");
  const res = await fetch(`${base}/blocknotes/?${canonicalQuery}&X-Amz-Signature=${signature}`);
  console.log("A 预签名:", res.status, (await res.text()).slice(0, 120));
}

// B. 头部鉴权但只签 host + x-amz-date（不带 x-amz-content-sha256 进签名，头部照发）
{
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const headers = [["host", host], ["x-amz-date", amzDate]];
  const signedHeaders = headers.map(([k]) => k).join(";");
  const canonicalHeaders = headers.map(([k, v]) => `${k}:${v}\n`).join("");
  const canonicalRequest = ["GET", "/blocknotes/", "", canonicalHeaders, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonicalRequest)].join("\n");
  const signature = createHmac("sha256", derive(region, date)).update(stringToSign).digest("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const res = await fetch(`${base}/blocknotes/`, { headers: { authorization, "x-amz-date": amzDate, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" } });
  console.log("B 最小签名头:", res.status, (await res.text()).slice(0, 120));
}
