<img width="586" height="607" alt="image" src="https://github.com/user-attachments/assets/ea1ee6b8-ab1c-44ad-83ef-11c59a91a4a7" />

# MF Override

One-click "start dev server + override" for the CWJ single-spa micro-frontends.

```
Chrome popup ──(start mf)──▶ agent (127.0.0.1:7979) ──▶ npm start in the MF folder (fixed PORT)
     ▲                                │
     └──── polls until the bundle is served ◀┘
then writes localStorage["import-map-override:@mpokket/mf-xxx"] = http://localhost:PORT/bundle.js
in the current tab and reloads it (the same thing the import-map-overrides UI does).
```

## Setup (once)

1. **Load the extension:** go to `chrome://extensions`, turn on *Developer mode*, click *Load unpacked*, and pick the `chrome-extension/` folder.
2. **Register the launcher** so the extension can start the agent itself:
   ```
   bash ~/Documents/webjoureny-extension/native-host/install.sh
   ```
   After this, opening the popup starts the agent in the background (logs go to `agent/agent.log`). The popup also has a **Start agent** button and a **Stop agent** button. Re-run the script if you move this folder or switch Node versions.
   You can still run the agent by hand with `npm run agent` if you want its output in a terminal.

## Use

Open the staging/UAT CWJ site (it must load `import-map-overrides`, so not prod or preprod) and click the extension icon:

- **Start & Override**: starts the MF's dev server, waits until the bundle is served, sets the override and reloads the tab. The job runs in the background, so you can close the popup while webpack compiles.
- **Override**: shown when the server is already running, either started by the agent or by hand (`external`).
- **Stop**: stops that MF's dev server and frees its port, whether the agent started it or you did. If the port is held by some other program (`port-busy`), click twice to confirm.
- **Remove override**, **logs**: as named. **Clear all overrides** also removes any overrides you set by hand.

## Config: `agent/mf.config.json`

`reposRoot` is the `cwj-web-journey` monorepo, and each MF's `repo` is its folder inside it (`apps/...` or `packages/...`). Each entry also has a port, the bundle filename, and the import-map **module names** to override. Those names come from `apps/root-config/service-discovery/{staging,uat}.json` and often differ from the package names. For example, `apps/auth-revamp` is loaded as `@mpokket/mf-auth`. Where staging and UAT use different names, both are listed.

Each app keeps its own dependencies, so run `npm install` inside an app's folder before starting it for the first time. Which apps appear as `repo missing` depends on the checked-out branch.

The agent passes `PORT` as an environment variable, which takes priority over the app's `.env`. The configured ports match each app's `envs/` files.

To add an MF, add an entry and restart the agent.

## Troubleshooting

- **`EMFILE: too many open files, watch …`** in the logs means the machine has run out of inotify instances (the default limit is 128, and each webpack, VS Code and Chrome uses some). Raise the limit:
  `sudo sysctl fs.inotify.max_user_instances=1024` (to make it permanent, add the same setting to `/etc/sysctl.d/99-inotify.conf`).
  Or set `"watchPolling": true` in the config. This uses more CPU but needs no sudo.
- A **`port-busy`** status means another process is on that port but isn't serving the expected bundle.
- **Security:** the agent only listens on 127.0.0.1 and refuses requests that carry a web-page `Origin`, so a website can't make it start processes.
