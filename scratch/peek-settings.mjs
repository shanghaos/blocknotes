// 只读：打印 settings.json 的键名；仅背景/主题/外观相关键打印值，疑似凭据的键一律遮蔽
import fs from "node:fs";
const file = process.argv[2];
const s = JSON.parse(fs.readFileSync(file, "utf8"));
const show = /^(background|wallpaper|theme|appearance|accent|lang|icons?|font|wall|paper)[\w:.-]*$/i;
const secret = /(key|token|secret|pass|auth|cred)/i;
for (const [k, v] of Object.entries(s)) {
  if (secret.test(k)) { console.log(k, "= <redacted>"); continue; }
  if (show.test(k)) console.log(k, "=", JSON.stringify(v).slice(0, 300));
  else console.log(k, "(" + typeof v + ")");
}
