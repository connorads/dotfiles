# Connect to the default browser profile of the user via Playwright Extension - drives the user's own browser.
# Use --extension=msedge for Microsoft Edge.
# The session name is the title of the tab group; pick a color to tell sessions apart.
# On macOS, App Data Protection can deny reading ~/Library/Application Support/Google/Chrome
# from agent shells, making `list --all` and bare `attach --extension=chrome` falsely report
# the extension as missing. Set PLAYWRIGHT_MCP_EXECUTABLE_PATH to skip the profile scan and
# open the extension connect tab directly:
#   PLAYWRIGHT_MCP_EXECUTABLE_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
#     playwright-cli attach --extension=chrome --session=finance --session-color=blue
playwright-cli attach --extension=chrome --session=finance --session-color=blue
playwright-cli -s=finance goto https://example.com
# Detach and close the tabs of the session, when the user does not need them
playwright-cli -s=finance detach --close-tabs

# To connect to a different browser profile, list the browsers and the browser profiles
# available to attach. Each entry gives the command to attach to it.
playwright-cli list --all
playwright-cli attach --cdp="extension://chrome/Profile 1"

# Connect to a running Chrome or Edge with remote debugging enabled. `attach` takes
# over the user's real browser windows and ignores the configured browser, so use it
# only when that browser's own state or behaviour is what you need.
playwright-cli attach --cdp=remote-debugging://chrome
playwright-cli attach --cdp=remote-debugging://msedge
