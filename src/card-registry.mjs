// 由 scripts/generate-card-registry.mjs 生成。请勿手改。
// 内置卡片的 manifest 快照：运行时从卡片目录发现卡片，这里只作缺省值（一次性命令、测试）。
import { validateCatalog } from "./platform/registry/manifest.mjs";

export const CARD_REGISTRY_HASH = "42b99a1cf20e11fc85a6e563347c1692a8a8b25bcf9e2e3ada1d92a5c1ed7699";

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
    ],
    "apiVersion": 2,
    "titles": {
      "en": "Proxy Status"
    },
    "serviceCapabilities": [
      "hostControl"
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
    ],
    "apiVersion": 2,
    "titles": {
      "en": "Usage"
    },
    "optionalServiceCapabilities": [
      "quota",
      "hostControl"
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
      "overlay",
      "attention"
    ],
    "requires": [
      "sessions"
    ],
    "apiVersion": 2,
    "titles": {
      "en": "Task Board"
    },
    "hasSettings": true,
    "optionalCapabilities": [
      "threads"
    ],
    "serviceCapabilities": [
      "board"
    ],
    "optionalServiceCapabilities": [
      "planHint"
    ]
  },
  {
    "id": "todo",
    "title": "待办",
    "version": 1,
    "defaultEnabled": false,
    "defaultOrder": 10,
    "layout": {
      "height": "content",
      "minHeight": 0,
      "scroll": "outer",
      "collapsible": true
    },
    "lifecycle": {
      "hidden": "retain",
      "start": "first-visible"
    },
    "state": {
      "scope": "global",
      "version": 1
    },
    "capabilities": [
      "rpc"
    ],
    "apiVersion": 2,
    "titles": {
      "en": "To-do"
    }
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
    ],
    "apiVersion": 2,
    "titles": {
      "en": "Hongguo"
    },
    "serviceCapabilities": [
      "mediaIntercept"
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
    ],
    "apiVersion": 2,
    "titles": {
      "en": "Emby"
    },
    "serviceCapabilities": [
      "mediaIntercept"
    ]
  }
]);

const CARD_MANIFESTS_BY_ID = new Map(CARD_MANIFESTS.map((manifest) => [manifest.id, manifest]));

export function getCardManifest(id) {
  return CARD_MANIFESTS_BY_ID.get(id) ?? null;
}
