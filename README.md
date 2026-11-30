<div align="center">

<img src="./assets/hero-banner.jpg" alt="Gesture Christmas Tree — MediaPipe AI Hand Gestures & 3D Canvas" width="100%" />

# 🎄 手势圣诞树 · Gesture Christmas Tree
### Interactive 3D Character Christmas Tree Powered by MediaPipe AI Hand Gestures

**七个手势点亮一棵 3D 字符圣诞树，第八步双手合十许下圣诞心愿 · 全程本地浏览器运行**

<p>
  <a href="https://zyb0618.github.io/gesture-christmas-tree/">
    <img src="https://img.shields.io/badge/Live_Demo-GitHub_Pages-111111?style=for-the-badge&logo=githubpages&logoColor=F6C90E" alt="Live Demo" />
  </a>
  <img src="https://img.shields.io/badge/MediaPipe-Tasks_Vision-0097A7?style=for-the-badge" alt="MediaPipe" />
  <img src="https://img.shields.io/badge/Vite-6.0-646CFF?style=for-the-badge&logo=vite&logoColor=white" alt="Vite" />
  <img src="https://img.shields.io/badge/Tests-109_Passed-3FA36D?style=for-the-badge" alt="109 Tests Passed" />
  <img src="https://img.shields.io/badge/License-MIT-F6C90E?style=for-the-badge" alt="MIT License" />
</p>

</div>

---

## 01 · 项目简介 / Overview

**手势圣诞树（Gesture Christmas Tree）** 是一款纯前端、隐私优先的 AI 手势交互 3D 创意网页应用。所有手部关键点识别均在浏览器本地通过 **MediaPipe Tasks Vision (WASM)** 完成，无需上传摄像头画面；通过连续 8 步自然手势，一步步将一棵由字符与光粒构筑的 3D 圣诞树从星环召唤、松枝生长、星芒绽放、彩灯缠绕到最终双手合十许愿点亮。

- **在线体验（GitHub Pages）**：https://zyb0618.github.io/gesture-christmas-tree/
- **隐私保护**：摄像头画面与手势模型推理 100% 运行在本机浏览器中，零数据上传。

---

## 02 · 核心亮点 / Highlights

- **✋ 8 步连续 AI 手势交互系统**：内置高鲁棒性手势状态机（抗关键点抖动、支持丢帧容错与冷却防误触），包含破拳张掌召唤星环、食指画圈筑树、捏合捻星绽放、摇指绕灯、双拳开花、下雪及双手合十许愿彩蛋。
- **🌲 3D 字符圣诞树渲染引擎**：纯 Canvas 自研 3D 字符与光粒渲染（`asciiTreeEngine.js`），支持鼠标/触屏拖拽旋转观察，搭配纯净录屏模式（`Esc` 退出）与内置画面录制（`recorder.js`）。
- **🎵 氛围音画系统**：内置可开关背景音乐与交互音效（`audio.js`）、顶部彩灯串与飘雪氛围装饰。
- **✅ 完备的自动化手势单测**：内置 `tests/gesture.test.mjs`，覆盖 109 项手势识别与抗噪声边界测试（**109 passed, 0 failed**）。

---

## 03 · 目录结构 / Project Structure

```text
gesture-christmas-tree/
├── index.html                  # 主界面与互动舞台
├── vite.config.js              # Vite 构建配置（支持 GitHub Pages 相对路径）
├── public/
│   ├── models/                 # 本地托管的 MediaPipe 手部识别模型
│   └── wasm/                   # 本地 MediaPipe WASM 运行时
├── src/
│   ├── asciiTreeEngine.js      # 3D 字符圣诞树与光粒渲染引擎
│   ├── handTracker.js          # MediaPipe 摄像头追踪与骨骼绘制
│   ├── gesture/                # 8 步手势识别状态机与防抖算法
│   ├── render/                 # 视觉渲染辅助模块
│   ├── wishOverlay.js          # 许愿高光彩蛋特效层
│   ├── recorder.js             # 舞台画面录制模块
│   ├── audio.js                # 交互音效与音乐控制
│   ├── main.js                 # 应用主控逻辑
│   └── style.css               # 节日暗黑视觉样式
└── tests/
    └── gesture.test.mjs        # 109 项手势识别自动化单元测试
```

---

## 04 · 本地运行与测试 / Local Development

```bash
# 1. 克隆仓库并安装依赖
git clone https://github.com/zyb0618/gesture-christmas-tree.git
cd gesture-christmas-tree
npm install

# 2. 启动本地开发服务器
npm run dev

# 3. 运行 109 项手势识别单元测试
npm run test:gesture

# 4. 生产构建
npm run build
```

---

<div align="center">
  <sub>Made by <a href="https://github.com/zyb0618">Yibo Zhao (赵艺博)</a> · MIT License</sub>
</div>
