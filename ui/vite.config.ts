import { createServer } from 'node:net';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';

// On the host the API is a sibling process on localhost; under `just up-dev`
// it is a separate container, where localhost would be the Vite container
// itself. compose.dev.yml sets API_URL accordingly.
const apiTarget = process.env.API_URL ?? `http://localhost:${process.env.PORT ?? '9090'}`;

// `||` so that an empty `UI_PORT=` means the default, as it does in Compose.
const uiPort = Number(process.env.UI_PORT || 5173);

function isPortTaken(port: number, host: string): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = createServer();
		// Other errors, such as IPv6 being disabled, do not mean the port is taken.
		probe.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'EADDRINUSE'));
		probe.listen(port, host, () => probe.close(() => resolve(false)));
	});
}

// `strictPort` only fails when Vite's own address is taken. `localhost` is both
// 127.0.0.1 and ::1 but Vite binds just one, so another dev server on the other
// one shares the port, and the browser may open the wrong app.
function exclusivePort(): Plugin {
	return {
		name: 'hako:exclusive-port',
		apply: 'serve',
		configureServer(server) {
			const listen = server.listen;
			server.listen = async (port, isRestart) => {
				const wanted = port ?? server.config.server.port;
				// A restart reuses the port this process already claimed.
				if (!isRestart) {
					for (const host of ['127.0.0.1', '::1', '0.0.0.0', '::']) {
						if (await isPortTaken(wanted, host)) {
							throw new Error(
								`Port ${wanted} is already in use (${host}). Set UI_PORT to a free port.`
							);
						}
					}
				}
				return listen(port, isRestart);
			};
		}
	};
}

// Polling is required where inotify does not cross the mount (the `just up-dev`
// container, Docker Desktop, a network filesystem) and is wasted CPU everywhere
// else, so it is opt-in rather than always on.
const usePolling = process.env.VITE_USE_POLLING === 'true';

// The backend registers exactly these four routes and then serves ./static as
// a catch-all (see App::new() in src/main.rs). The UI calls them with relative
// paths — `fetch('/config')` — so without this block the dev server answers
// them itself and every request 404s against SvelteKit's router. Anything not
// listed here stays with Vite, which is what serves the SvelteKit routes.
const apiRoutes = ['/config', '/upload', '/file', '/img'];

export default defineConfig({
	plugins: [
		tailwindcss(),
		sveltekit({
			// Consult https://svelte.dev/docs/kit/integrations
			// for more information about preprocessors
			preprocess: vitePreprocess(),

			// Emits a <meta http-equiv="content-security-policy"> into the prerendered
			// HTML with a sha256 of SvelteKit's own inline bootstrap script, so the
			// page can run under script-src without 'unsafe-inline'. Hash mode (not
			// nonce) because adapter-static output is served as plain files by Actix,
			// with no server to mint a per-request nonce.
			//
			// This only covers scripts SvelteKit generates. Anything hand-written in
			// app.html must be an external file — see static/theme.js.
			csp: {
				mode: 'hash',
				directives: {
					'script-src': ['self']
				}
			},

			// adapter-auto only supports some environments, see https://svelte.dev/docs/kit/adapter-auto for a list.
			// If your environment is not supported, or you settled on a specific environment, switch out the adapter.
			// See https://svelte.dev/docs/kit/adapters for more information about adapters.
			adapter: adapter({
				pages: 'build',
				assets: 'build',
				fallback: 'index.html',
				precompress: false,
				strict: true
			})
		}),
		exclusivePort()
	],
	server: {
		port: uiPort,
		strictPort: true,
		watch: {
			usePolling,
			interval: 250,
			// `just build-ui` writes into these, and without the exclusion the dev
			// server fires a full reload for every file the build emits.
			ignored: ['**/build/**', '**/.svelte-kit/output/**', '**/.svelte-kit/generated/**']
		},
		proxy: Object.fromEntries(
			apiRoutes.map((route) => [
				route,
				{
					target: apiTarget,
					// Not changeOrigin: the backend is same-origin in production, and
					// forwarding the original Host keeps dev behaviour identical.
					changeOrigin: false
				}
			])
		)
	}
});
