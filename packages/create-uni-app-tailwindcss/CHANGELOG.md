# create-uni-app-tailwindcss

## 0.3.1

### Patch Changes

- 升级默认模板的 weapp-tailwindcss 至 5.8.2 和 uni-app 至 5.39 编译器，并验证多端构建与热更新。

## 0.3.0

### Minor Changes

- 升级默认模板依赖与 weapp-tailwindcss 至 5.8.0，并完成 H5、App 及多端小程序构建与热更新验证。

## 0.2.0

### Minor Changes

- 升级模板与脚手架的稳定兼容依赖，采用 pnpm 12.18、TypeScript 7 和新版代码规范工具；Node.js 最低要求调整为 22.23.4、24.22.1 或 26.12.1。统一 pnpm 构建授权配置，修复格式化工具链的 tinypool 严重漏洞，并适配 Stylelint 18。

## 0.1.7

### Patch Changes

- 升级模板与脚手架的兼容范围内依赖，保持 uni-app、Vue、Vite 和跨端编译工具链版本一致。

- 将默认模板的 weapp-tailwindcss 升级至 5.7.2，并验证多平台构建与样式热更新。

## 0.1.6

### Patch Changes

- 修复模板中 `@intlify` 依赖的安全版本覆盖，避免生成项目继承易受攻击的版本。

## 0.1.5

### Patch Changes

- CLI 打包器从 tsup 迁移至 tsdown，并保持 `dist/cli.js` 发布入口兼容。

## 0.1.4

### Patch Changes

- upgrade deps

- 修正 uni-app 模板的 ESLint 兼容配置，移除无用演示日志和旧微信自动化依赖，统一使用 weapp-ide-cli。

- 升级模板与仓库工具链依赖，统一 uni-app 编译器和 Vue 兼容版本，更新 pnpm 与 Node.js 要求，并修复脚手架依赖一致性及运行环境检查。

## 0.1.3

### Patch Changes

- 生成的 uni-app 项目现在包含 VS Code 的 ESLint、Stylelint、Tailwind CSS 配置和扩展推荐。

- 升级模板、脚手架和仓库工具链依赖，统一更新锁文件并提升生成项目的构建与测试工具版本。

- 完善每日用户全生命周期测试，覆盖 H5 浏览器 E2E 与热更新，以及 App、微信、支付宝和抖音端的增量编译和生产构建。

- deps upgrade

## 0.1.2

### Patch Changes

- 更新默认模板依赖并补充多平台 HMR 验证，生成项目获得更完整的质量保障。

## 0.1.1

### Patch Changes

- 迁移并修复模板的多平台 HMR 验收，确保测试产物不会进入生成项目。

- 移除生成模板中的仓库 QA 钩子，并新增 candidate 与 npm latest 的每日真实用户全生命周期回归。

- 将依赖升级拆分为通用依赖和 uni-app 编译工具链两个命令，避免普通升级破坏 uni-app 的版本兼容关系。
