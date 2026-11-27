// SPDX-License-Identifier: GPL-3.0-or-later
// 上流 Trk-Nexus/trk の capacitor.config.ts と同一の appId / webDir を維持する
// （アプリID com.trk.agrg は PWA 版と揃え、将来の置き換え・移行で混乱を避けるため）。
import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.trk.agrg",
  appName: "trk! — AGRG",
  webDir: "mobile-web",
  bundledWebRuntime: false,
  server: {
    // Keep WebView URLs secure so APIs that require a secure context can work
    // where Android WebView supports them. Do not point the app at localhost.
    androidScheme: "https"
  }
};

export default config;
