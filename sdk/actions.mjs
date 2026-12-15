// 卡片向 Agent 暴露动作（Card Action 协议）用的公共库：卡片的 actions.mjs 只从这里引入。
// 动作在 CLI（`agent-companion action <cardId> <action>`）里经平台给的 api 执行，api 只含 manifest 声明过的后台接口。
export { actionError, defineCardActions } from "../src/core/actions/index.mjs";
export { boardActions } from "../src/core/board/actions.mjs";
