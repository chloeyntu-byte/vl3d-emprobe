# EMprobe

A plugin for [Layout 3D Viewer](https://github.com/chloeyntu-byte/layout-3d-viewer) (1.3 or later) that
answers two questions about the inductors and transformers in a layout:

* **How far does the magnetic field reach, and how strong is it in the middle of the coil?** Shown as a
  point cloud (linear or logarithmic, with a threshold that makes the range visible), as shells, or as a slice.
* **How much of a line actually carries current at this frequency?** The thick-metal lines are drawn in 3-D
  with their non-conducting core; a table gives 2δ/w, the conducting share of the section and Rac/Rdc for
  every layer and line width.

It is a fast estimate for layout iteration, not an EM solver. Everything runs in the browser (a Web Worker);
there is no backend, and no GPU is needed.

![The magnetic field around the coil of an oscillator as a cloud of points on a logarithmic colour scale, driven by the simulated current](docs/screenshots/field.webp)

[中文说明](#中文说明) · [The VL3D suite](#part-of-the-vl3d-suite)

| | |
|---|---|
| ![The coil drawn with its non-conducting core, and a table with 2δ/w and Rac/Rdc of the line width](docs/screenshots/skin-depth.webp) | ![The keep-out boundary as a red shell around the coil, and a list of the modules inside with their field and distance](docs/screenshots/keep-out.webp) |
| **Skin depth**: the part of the line that carries no current, in 3D | **Keep-out check**: what lies inside the field, module by module |

The pictures show the example "LC oscillator with currents" of the Iprobe plugin, a fictional layout.

## Part of the VL3D suite

![Layout 3D Viewer is the engine; RCprobe, Iprobe and EMprobe add analysis to it; RCprobe and Iprobe share the Python backend probecore; EMprobe runs in the browser only](docs/suite.svg)

| Repository | What it is |
|---|---|
| [layout-3d-viewer](https://github.com/chloeyntu-byte/layout-3d-viewer) | the engine: opens, searches, cuts and draws the layout. Every plugin needs it |
| [vl3d-rcprobe](https://github.com/chloeyntu-byte/vl3d-rcprobe) | RCprobe: how much R and C a net has, to what, and where it comes from |
| [vl3d-iprobe](https://github.com/chloeyntu-byte/vl3d-iprobe) | Iprobe: which wire or via carries more than its layer allows, with simulated currents |
| [vl3d-emprobe](https://github.com/chloeyntu-byte/vl3d-emprobe) | EMprobe: how far the field of a coil reaches, and how much of a line carries current |
| [vl3d-probecore](https://github.com/chloeyntu-byte/vl3d-probecore) | the Python backend RCprobe and Iprobe share; the viewer starts it when it is needed |

* **Only EMprobe**: you need the viewer and this repository, nothing else; it does not use probecore. See [Install](#install).
* **All three plugins**: [one block of commands](https://github.com/chloeyntu-byte/vl3d-probecore#everything-at-once) in the README of probecore. With Iprobe's currents loaded, EMprobe shows the field of those currents instead of 1 A.

## Install

Needed: Linux with git, Node.js 18 or later, and Python 3 for the viewer. The commands put [Layout 3D Viewer](https://github.com/chloeyntu-byte/layout-3d-viewer) (1.3.0 or later) and this plugin into the
current folder and start the viewer. Paste them into `bash` (type `bash` first if you use csh or tcsh); leave out the first line and set `VL3D` to your `bin/vl3d` if you
have the viewer already. There is nothing to build: this repository is the plugin, and its folder has to stay where it is.

<!-- check: web emprobe -->
```bash
git clone https://github.com/chloeyntu-byte/layout-3d-viewer
VL3D=$PWD/layout-3d-viewer/bin/vl3d
git clone https://github.com/chloeyntu-byte/vl3d-emprobe
$VL3D plugins add ./vl3d-emprobe
$VL3D web
```

To open GDSII or OASIS files the viewer needs a Python with gdstk: see [its instructions](https://github.com/chloeyntu-byte/layout-3d-viewer#install--quick-start). To update, `git pull` in both folders.

Without internet access: download the source archives of the [viewer](https://github.com/chloeyntu-byte/layout-3d-viewer/releases) and of [this plugin](https://github.com/chloeyntu-byte/vl3d-emprobe/releases), copy them over, unpack them, and
give the plugin's folder to `bin/vl3d plugins add`.

Open a layout, then choose **Analysis ▾ → EMprobe: field & skin depth** (or add `&mode=emprobe` to the
address). To try it: `examples/octagon-inductor.json`, `examples/twin-coils.json` (set one phase to 180° and
watch the far field cancel), `examples/stacked-transformer.json`, `examples/coil-in-circuit.json`.

Passive devices are found by name (the viewer's *Inspector → Passives*). If yours is not listed, select its
module, net or trace result and press **Add selection**. Which metal is thick and how well it conducts comes from
the viewer's *Technology* window. When simulated currents are loaded (for example by [Iprobe](https://github.com/chloeyntu-byte/vl3d-iprobe)), the field is
shown for them instead of 1 A. *Keep-out check* lists what sits inside the field, module by module.

The model, all controls and the limits are described in [docs/EMPROBE.md](docs/EMPROBE.md).

## Tests

```sh
node tests/core.test.mjs
node tests/skin-cloud.test.mjs
node tests/keepout.test.mjs
VL3D_VIEWER=path/to/layout-3d-viewer node tests/browser.test.mjs   # needs Chromium and playwright-core
```

`tools/` holds the generators of the synthetic example layouts.

## 中文说明

EMprobe 是 Layout 3D Viewer 的磁场与趋肤插件，全部在浏览器里算，不需要 Python，也不需要显卡。**它是用于版图迭代的快速估算，不是电磁求解器。**

* **磁场**：电感、变压器周围的磁场用点云、壳或切面显示，可选线性或对数，调阈值就能看清影响范围；禁区检查列出范围内的东西。
* **趋肤深度**（只看厚金属）：三维画出每段线里不导电的芯，并给出 2δ/w、导电面积占比和 Rac/Rdc。

线圈按名字识别，也可以手动标记；没有激励文件时按 1 A。不含衬底、屏蔽和邻近金属的涡流，也不含匝间邻近效应。

| | |
|---|---|
| ![线圈里不导电的芯，以及该线宽的 2δ/w 和 Rac/Rdc](docs/screenshots/skin-depth.webp) | ![线圈外的红色禁区边界，以及禁区内各模块的磁场和距离](docs/screenshots/keep-out.webp) |
| **趋肤深度**：三维画出线里不导电的部分 | **禁区清单**：磁场范围内有哪些模块 |

图里用的是 Iprobe 插件自带的虚构版图 “LC oscillator with currents”。

### 在 VL3D 体系里的位置

![Layout 3D Viewer 是引擎，RCprobe、Iprobe、EMprobe 三个插件往上加分析功能；RCprobe 和 Iprobe 共用 Python 后端 probecore，EMprobe 只在浏览器里运行](docs/suite.svg)

| 仓库 | 是什么 |
|---|---|
| [layout-3d-viewer](https://github.com/chloeyntu-byte/layout-3d-viewer) | 引擎：打开、查找、剖切、显示版图，每个插件都需要它 |
| [vl3d-rcprobe](https://github.com/chloeyntu-byte/vl3d-rcprobe) | RCprobe：一条 net 有多少 R 和 C，对谁，来自哪里 |
| [vl3d-iprobe](https://github.com/chloeyntu-byte/vl3d-iprobe) | Iprobe：按仿真电流，哪段线、哪组过孔超过本层限值 |
| [vl3d-emprobe](https://github.com/chloeyntu-byte/vl3d-emprobe) | EMprobe：线圈的磁场影响到多远，线宽里有多少在导电 |
| [vl3d-probecore](https://github.com/chloeyntu-byte/vl3d-probecore) | RCprobe 和 Iprobe 共用的 Python 后端，用到时由查看器启动 |

* **只用 EMprobe**：需要查看器和本仓库，不用 probecore，见下面的安装。
* **三个插件都装**：用 probecore 的 README 里的[一段命令](https://github.com/chloeyntu-byte/vl3d-probecore#everything-at-once)。载入 Iprobe 的仿真电流后，EMprobe 按实际电流显示磁场，而不是按 1 A。

### 安装

需要 Linux、git、Node.js 18 以上，查看器还要 Python 3。整段粘贴到 `bash` 里执行（平时用 csh / tcsh 的先输入 `bash`）；已经有查看器的，去掉第一行，把 `VL3D` 指到自己的 `bin/vl3d`。

<!-- check: web emprobe -->
```bash
git clone https://github.com/chloeyntu-byte/layout-3d-viewer
VL3D=$PWD/layout-3d-viewer/bin/vl3d
git clone https://github.com/chloeyntu-byte/vl3d-emprobe
$VL3D plugins add ./vl3d-emprobe
$VL3D web
```

插件目录要一直留着。查看器打开 GDSII / OASIS 还需要带 gdstk 的 Python，见[查看器的安装说明](https://github.com/chloeyntu-byte/layout-3d-viewer/blob/main/README.zh-CN.md)。更新时在两个目录里各执行一次 `git pull`。

不能联网的机器：下载[查看器](https://github.com/chloeyntu-byte/layout-3d-viewer/releases)和[本插件](https://github.com/chloeyntu-byte/vl3d-emprobe/releases)的源码压缩包，拷过去解压，把插件目录交给查看器的 `bin/vl3d plugins add`。

需要 Layout 3D Viewer 1.3.0 或更新版本。打开版图后选 **Analysis ▾ → EMprobe**。模型、控件和限制见 [docs/EMPROBE.md](docs/EMPROBE.md)。

## License

MIT
