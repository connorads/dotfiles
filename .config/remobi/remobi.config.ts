// remobi configuration - tailored to local tmux bindings

const customDrawerButtons = [
	{
		id: 'sessions',
		label: 'Sessions',
		description: 'Open tmux session picker',
		action: { type: 'send', data: '\x02s' },
	},
	{
		id: 'windows',
		label: 'Windows',
		description: 'Open tmux window tree',
		action: { type: 'send', data: '\x02w' },
	},
	{
		id: 'tmux-split-vertical',
		label: 'Split |',
		description: 'Split pane vertically in cwd',
		action: { type: 'send', data: '\x02|' },
	},
	{
		id: 'tmux-split-horizontal',
		label: 'Split —',
		description: 'Split pane horizontally in cwd',
		action: { type: 'send', data: '\x02-' },
	},
	{
		id: 'detach',
		label: 'Detach',
		description: 'Detach tmux client',
		action: { type: 'send', data: '\x02d' },
	},
] as const

const preferredDrawerOrder = [
	'sessions',
	'windows',
	'detach',
	'tmux-new-window',
	'tmux-split-vertical',
	'tmux-split-horizontal',
	'tmux-zoom',
	'tmux-copy',
	'tmux-help',
	'tmux-kill-pane',
	'combo-picker',
] as const

export default {
	font: { mobileSizeDefault: 12 },
	gestures: { doubleTap: { enabled: false } },
	mobile: {
		initData: null,
	},
	floatingButtons: [
		{
			position: 'top-left',
			buttons: [
				{
					id: 'zoom',
					label: 'Zoom',
					description: 'Toggle pane zoom',
					action: { type: 'send', data: '\x02z' },
				},
			],
		},
	],
	drawer: {
		buttons: (defaults) => {
			const buttonsById = new Map()

			for (const button of defaults) {
				buttonsById.set(button.id, button)
			}

			for (const button of customDrawerButtons) {
				buttonsById.set(button.id, button)
			}

			const orderedButtons = []

			for (const id of preferredDrawerOrder) {
				const button = buttonsById.get(id)
				if (button !== undefined) {
					orderedButtons.push(button)
					buttonsById.delete(id)
				}
			}

			for (const button of buttonsById.values()) {
				orderedButtons.push(button)
			}

			return orderedButtons
		},
	},
}
