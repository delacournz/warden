import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	// One React for the whole bundle: apogee pins its react peer exactly, so a version skew makes bun nest a second
	// copy under it, and an apogee component calling a hook (Slider's useMemo) then sees no dispatcher.
	resolve: { tsconfigPaths: true, dedupe: ["react", "react-dom"] },
	plugins: [
		tailwindcss(),
		tanstackRouter({
			routesDirectory: "src/_routes",
			routeFileIgnorePattern: "\\.test\\.(tsx?|jsx?)$",
		}),
		react(),
	],
	clearScreen: false,
	server: {
		port: 3231,
		strictPort: true,
		watch: { ignored: ["**/src-tauri/**"] },
	},
});
