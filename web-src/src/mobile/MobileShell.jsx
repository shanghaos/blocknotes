// 手机壳入口：App 在手机壳下挂这三个插槽（顶栏 / 导航页 / 命令式底部面板宿主），
// 其余布局样式见 mobile.css（限定在 :root[data-shell="mobile"] 下）。

import "./mobile.css";

export { MobileTopBar } from "./MobileTopBar.jsx";
export { MobileNavigator } from "./MobileNavigator.jsx";
export { MobileSheetHost } from "./MobileSheetHost.jsx";
