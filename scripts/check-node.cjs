// 古い Node.js でも、アプリを読み込む前に対処を表示する。
const minimum = require("../package.json").engines.node.slice(2);
const [major, minor] = process.versions.node.split(".").map(Number);
const [requiredMajor, requiredMinor] = minimum.split(".").map(Number);
if (major < requiredMajor || (major === requiredMajor && minor < requiredMinor)) {
  console.error(`Node.js ${process.version} では動きません。${minimum} 以降に更新し、npm ci をやり直してください。`);
  process.exit(1);
}
