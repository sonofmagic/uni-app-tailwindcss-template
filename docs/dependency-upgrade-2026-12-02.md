# 2026-12-02 依赖升级与验证报告

## 升级范围

默认模板将 `weapp-tailwindcss` 从 `5.7.4` 升到 `5.8.0`，并更新兼容范围内的工具依赖。根工作区、模板和 CLI 测试工具统一使用 pnpm `12.25.1`。两份 lockfile 均通过该版本的冻结安装。

| 包 | 升级前 | 升级后 |
| --- | --- | --- |
| `weapp-tailwindcss` | `5.7.4` | `5.8.0` |
| `weapp-ide-cli` | `6.4.3` | `6.4.7` |
| `@icebreakers/eslint-config` | `8.0.17` | `8.0.24` |
| `@icebreakers/stylelint-config` | `6.0.3` | `6.0.9` |
| `eslint` | `10.14.0` | `10.16.0` |
| `stylelint` | `18.0.0` | `18.1.0` |
| `postcss` | `8.5.32` | `8.5.34` |
| `autoprefixer` | `10.6.2` | `10.7.1` |
| `repoctl` | `6.5.4` | `6.6.12` |
| `vitest` | `5.1.0` | `5.1.2` |
| `@playwright/test` / `playwright` | `1.65.0` | `1.65.2` |
| `wrangler` | `4.160.1` | `4.170.0` |
| `@types/node` | `26.6.6` | `26.6.11` |

继续保留 DCloud 正式编译器 `3.0.0-5030420261029002`、`@dcloudio/types 3.4.31`、Vue `3.4.21`、Vite `5.2.8`、Rollup `4.14.3`、Pinia `2.2.4` 和 vue-i18n `9.14.5`。这些版本受 uni-app peer 约束；DCloud `vue3` 最新 tag 仍为 alpha，Pinia `2.3.1` 要求 Vue `^3.5.11`。`weapp-tailwindcss 5.8.0` 的 peer 范围支持当前 Vite 5 与 Tailwind 4。

根 workspace 和独立模板都增加了 `proxy-addr 2.0.8` override。pnpm 审计确认该项修复后，critical advisory 从 1 降为 0。

## 验证结果

| 验证 | 结果 |
| --- | --- |
| 根 workspace、独立模板 frozen install | PASS，pnpm `12.25.1` |
| ESLint、Stylelint | PASS；ESLint 配置仍输出 3 条 `@stylistic` deprecated rule 提示 |
| CLI typecheck 与打包 | PASS |
| `test:e2e` | PASS，6 项 |
| `test:e2e:daily:unit` | PASS，63 项 |
| H5、App、微信、支付宝、头条生产构建 | PASS |
| App CSS artifact 检查、Workers dry-run | PASS |
| App、微信、支付宝、头条 artifact HMR | PASS |
| H5 浏览器 HMR、微信真实运行时 HMR | PASS |
| iOS App HMR | PASS，使用已运行的 iPhone 17 Pro / iOS 26.5 模拟器 |
| Android App HMR | PASS，后续使用新建的 Android 15 / API 35 AVD 验证 |
| 支付宝、头条真实运行时 | BLOCKED，需要厂商 IDE 人工运行；构建和 artifact HMR 已通过 |
| 最终多端预检 | BLOCKED 汇总；H5、iOS、微信 PASS，Android、支付宝、头条 BLOCKED |

候选包和 npm latest 生成项目生命周期都在 Node `22.23.4` 与 `24.22.3` 下完成。四组来源/Node 组合各自的 5 项 Playwright 生命周期测试均通过，覆盖生成卫生、安装、H5 桌面/移动、H5 HMR、四端产物 HMR、五端构建及部署产物。候选与 npm latest 的合同指纹比较按现有合同返回 FAIL，因为候选包尚未发布。

## Android follow-up

后续创建 AVD `UniAppTailwindcssApi35`，使用 Android 15 / API 35、Google APIs ARM64 和 Pixel 5 profile。首次运行停在 HBuilder 调试基座的电话权限弹窗，测试仅在该新 AVD 上授予 `READ_PHONE_STATE` 和 `CALL_PHONE` 后重跑通过。断言确认更新前后的颜色、圆角、页面尺寸与样式资源，App 进程保持不变且无运行时错误。

测试报告、设备截图和日志位于 `packages/template/.hmr-artifacts/android-emulator-2026-12-02/retry/`。测试结束后关闭本次启动的 `emulator-5558`，保留 AVD 配置供后续复用；既有 `emulator-5556` 保持运行。该 AVD 关机时最终预检仍会把 Android 标为 `BLOCKED`，启动它后可用 `--device-id emulator-5558` 指定测试目标。

```text
candidate  d0c003e37605c41e9f35387e1cfa7a0c7ff0409892188ad848283e171a9a4076
npm latest aff64b115d4cd4788814e84552f0a65cae4d11d090980c36d03da9ecdc50dab2
```

最终 `pnpm audit` 仍有上游 advisory。根 workspace 为 65 项，含 0 critical、23 high、30 moderate、12 low；独立模板为 67 项，含 0 critical、25 high、30 moderate、12 low。其余主要来自 DCloud 固定的 Vite、Rollup、PostCSS 与旧 Express 链，以及 Vue 3.4 / vue-i18n 9。未越过 uni-app 兼容约束做全局覆盖。

H5 和 App 构建另有既有 `webCompat` 提示，Chrome 91 / AppleWebKit 537.36 基线高于 Vite CSS target chrome53。构建和 HMR 均通过。测试证据保存在忽略目录 `packages/template/.hmr-artifacts/upgrade-2026-12-02/`，本次未发布或部署。
