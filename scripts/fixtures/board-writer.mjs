// 看板并发测试用的真实子进程：对同一份看板执行确定性写入。
// 用法：node board-writer.mjs <dataDir> <writer> <count> [mode]
// - mode=rename（缺省）：把自己的任务连续改名 count 次，每次都是有效修改；
// - mode=crash：拿到文件锁后在写盘前异常退出，模拟写入器崩溃留下的锁。
import { BoardStore, boardPaths } from "../../src/core/board/store.mjs";

const [dataDir, writer, countText, mode = "rename"] = process.argv.slice(2);
const store = new BoardStore({ paths: boardPaths({ dataDir }), isValidId: (id) => /^[a-z0-9-]{8,}$/.test(id), lockTimeoutMs: 60_000 });
const threadId = `writer-${writer.padStart(4, "0")}`;
const count = Number(countText);

if (mode === "crash") {
  await store.transact(() => { process.exit(3); });
} else {
  for (let index = 0; index < count; index += 1) {
    await store.transact((draft) => {
      const task = draft.tasks.find((item) => item.threadId === threadId);
      if (!task) throw new Error(`缺少任务 ${threadId}`);
      task.customName = `w${writer}-${index}`;
      task.seenAt += 1;
      return { changed: true };
    });
  }
}
process.stdout.write("done\n");
