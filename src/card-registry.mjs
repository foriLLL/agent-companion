// 由 scripts/generate-card-registry.mjs 生成。请勿手改。
// 内置卡片的 manifest 快照：运行时从卡片目录发现卡片，这里只作缺省值（一次性命令、测试）。
import { validateCatalog } from "./platform/registry/manifest.mjs";

export const CARD_REGISTRY_HASH = "7d0aa767bc54426af8e705b6410f60b34701c1d501b32e1408e2661e40bdcc4a";

export const CARD_MANIFESTS = validateCatalog([
  {
    "id": "proxy",
    "title": "代理状态",
    "version": 2,
    "defaultEnabled": true,
    "defaultOrder": 0,
    "layout": {
      "height": "content",
      "minHeight": 0,
      "scroll": "outer"
    },
    "lifecycle": {
      "hidden": "suspend",
      "start": "first-visible"
    },
    "state": {
      "scope": "global",
      "version": 1
    },
    "capabilities": [
      "rpc"
    ],
    "requires": [
      "proxyLaunch"
    ]
  },
  {
    "id": "usage",
    "title": "额度",
    "version": 1,
    "defaultEnabled": false,
    "defaultOrder": 2,
    "layout": {
      "height": "content",
      "minHeight": 0,
      "scroll": "outer",
      "collapsible": true
    },
    "lifecycle": {
      "hidden": "suspend",
      "start": "first-visible"
    },
    "state": {
      "scope": "global",
      "version": 1
    },
    "capabilities": [
      "rpc",
      "host"
    ],
    "requires": [
      "quota"
    ]
  },
  {
    "id": "tasks",
    "title": "任务看板",
    "version": 1,
    "defaultEnabled": true,
    "defaultOrder": 5,
    "layout": {
      "height": "content",
      "minHeight": 0,
      "scroll": "outer",
      "collapsible": true
    },
    "lifecycle": {
      "hidden": "retain",
      "start": "immediate"
    },
    "state": {
      "scope": "global",
      "version": 1
    },
    "capabilities": [
      "rpc",
      "threads",
      "overlay",
      "attention"
    ],
    "requires": [
      "sessions"
    ]
  },
  {
    "id": "hongguo",
    "title": "红果短剧",
    "version": 1,
    "defaultEnabled": true,
    "defaultOrder": 20,
    "layout": {
      "height": "viewport",
      "minHeight": 320,
      "scroll": "inner",
      "collapsible": true
    },
    "lifecycle": {
      "hidden": "retain",
      "start": "first-visible"
    },
    "state": {
      "scope": "target",
      "version": 1
    },
    "capabilities": [
      "rpc",
      "storage"
    ]
  },
  {
    "id": "emby",
    "title": "Emby",
    "version": 1,
    "defaultEnabled": true,
    "defaultOrder": 40,
    "layout": {
      "height": "viewport",
      "minHeight": 320,
      "scroll": "inner",
      "collapsible": true
    },
    "lifecycle": {
      "hidden": "retain",
      "start": "first-visible"
    },
    "state": {
      "scope": "target",
      "version": 1
    },
    "capabilities": [
      "rpc",
      "storage"
    ]
  }
]);

const CARD_MANIFESTS_BY_ID = new Map(CARD_MANIFESTS.map((manifest) => [manifest.id, manifest]));

export function getCardManifest(id) {
  return CARD_MANIFESTS_BY_ID.get(id) ?? null;
}
