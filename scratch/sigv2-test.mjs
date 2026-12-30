// 一次性诊断：对 192.168.3.233:9900 试 AWS Signature V2（部分 NAS S3 只支持 v2）
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const settings = JSON.parse(readFileSync("E:/workspace/Project/blocknotes/.dev-data/settings.json", "utf8"));
const ak = settings.sync.accessKey;
const sk = settings.sync.secretKey;

const method = "GET";
const resource = "/blocknotes/";
const amzDate = new Date().toUTCString().replace("GMT", "GMT"); // v2 用 Date 头
const stringToSign = [method, "", "", amzDate, resource].join("\n");
const sig = createHmac("sha1", sk).update(stringToSign).digest("base64");

const res = await fetch(`http://192.168.3.233:9900${resource}`, {
  headers: { date: amzDate, authorization: `AWS ${ak}:${sig}` },
});
console.log("v2 status:", res.status);
console.log(await res.text());
