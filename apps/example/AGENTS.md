# @delacour/warden-example

Expo dogfood app for warden e2e. Before touching an Expo/EAS/RN API, read the `expo` major in `package.json` and the matching `https://docs.expo.dev/versions/v<major>.0.0/`; do not answer from memory.

- Specs read the AX tree, not the React tree: mark every view a spec taps or asserts `accessible`. A missing node is fixed in the component, never with retries or waits in the spec; compare `screen-at-failure.txt` first.
- Never start Metro or export device env vars for a suite: `warden e2e <suite>` does both.
- Happy paths are `describe.serial` journeys (one launch in `beforeAll`, one check per test); a test that needs a fresh launch stays a plain `test`; `afterAll` undoes condition changes.
- Do not remove `NO_AUTOFILL` (`src/app/sign-in.tsx`) or the pulsar patch; each explains itself at the point of use.
