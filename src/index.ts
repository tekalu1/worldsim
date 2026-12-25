// WorldSim を別の Node のアプリに組み込むときの、ただ 1 つの入口。外から使ってよいのはここに出すものだけ。
// ここから読み込むもの（中核・台本・Claude API の口）は、コンテナ・ブラウザー・MCP・Studio を読まない（test/embed.test.ts）。
export { simulate, ModelError } from "./embed/simulate.ts";
export { compare, type CompareOptions } from "./embed/compare.ts";
export { office, type OfficePerson } from "./embed/office.ts";
export { claudeApi, scripted, type ClaudeApiOptions, type Model, type ModelReply, type ModelRequest, type ScriptStep } from "./embed/models.ts";
export { SHARED_DIR } from "./core/environment.ts";
export { ValidationError } from "./core/validate.ts";
export type * from "./embed/types.ts";
