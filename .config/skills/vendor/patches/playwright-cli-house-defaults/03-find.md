# Connect to the default browser profile of the user via Playwright Extension.
# Use --extension=msedge for Microsoft Edge.
# The session name is the title of the tab group; pick a color to tell sessions apart.
playwright-cli attach --extension=chrome --session=finance --session-color=blue
playwright-cli -s=finance goto https://example.com
# Detach and close the tabs of the session, when the user does not need them
playwright-cli -s=finance detach --close-tabs

# To connect to a different browser profile, list the browsers and the browser profiles
# available to attach. Each entry gives the command to attach to it.
playwright-cli list --all
playwright-cli attach --cdp="extension://chrome/Profile 1"

# Connect to a running Chrome or Edge with remote debugging enabled
playwright-cli attach --cdp=remote-debugging://chrome
playwright-cli attach --cdp=remote-debugging://msedge
