import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {TailscaleClient} from './tailscaleClient.js';
import {PinnedNodes} from './pinnedNodes.js';

const POLL_INTERVAL_SECONDS = 5;
const EXIT_NODE_MAX_HEIGHT = 300;

function nodeName(node) {
    return node.HostName
        || node.DNSName?.split('.')[0]
        || node.ID || '';
}

function sortByName(a, b) {
    return nodeName(a).localeCompare(nodeName(b));
}

const TOGGLE_SETTINGS = [
    {key: 'CorpDNS', label: 'Accept DNS',
        desc: 'Tailnet DNS (MagicDNS)',
        hint: 'Resolve tailnet hostnames via MagicDNS'},
    {key: 'RouteAll', label: 'Accept Routes',
        desc: 'Subnet routes from other nodes',
        hint: 'Access subnets shared by other nodes'},
    {key: 'ExitNodeAllowLANAccess', label: 'Allow LAN (exit node)',
        desc: 'Local network access through exit node',
        hint: 'Keep local network access when using exit node'},
    {key: 'ShieldsUp', label: 'Shields Up',
        desc: 'Incoming connections blocked',
        hint: 'Block all incoming tailnet connections'},
    {key: 'RunSSH', label: 'SSH Server',
        desc: 'Tailscale SSH server',
        hint: 'Let tailnet members SSH with Tailscale identity'},
    {key: 'RunWebClient', label: 'Web Interface',
        desc: 'Device management web UI',
        hint: 'Manage this node from a browser'},
];

const TailscaleToggle = GObject.registerClass(
class TailscaleToggle extends QuickSettings.QuickMenuToggle {
    _init() {
        super._init({
            title: 'Tailscale',
            subtitle: 'Initializing...',
            iconName: 'network-vpn-symbolic',
            toggleMode: true,
        });

        this._client = new TailscaleClient();
        this._pinned = new PinnedNodes();
        this._pollSourceId = null;
        this._delayedRefreshId = null;
        this._updatingPrefs = false;
        this._destroyed = false;
        this._notifSource = null;

        this._selectedCountry = null;
        this._exitNodeData = null;

        this.menu.setHeader('network-vpn-symbolic', 'Tailscale');

        // Force scrollbar: QuickToggleMenu lacks max-height, so
        // _needsScrollbar() returns false by default.
        this._exitNodeSubmenu = new PopupMenu.PopupSubMenuMenuItem(
            'Exit Node');
        this._exitNodeSubmenu.menu._needsScrollbar = () => true;
        this._exitNodeSubmenu.menu.actor.style =
            `max-height: ${EXIT_NODE_MAX_HEIGHT}px;`;
        this.menu.addMenuItem(this._exitNodeSubmenu);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._switches = TOGGLE_SETTINGS.map(({key, label, desc, hint}) => {
            const item = new PopupMenu.PopupSwitchMenuItem(label, false);
            item.label.clutter_text.set_markup(
                `${label}\n<span size="small" alpha="50%">${hint}</span>`);
            item.label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            item.label.clutter_text.line_wrap = true;
            item.label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            item.connect('toggled', (_item, state) => {
                if (this._updatingPrefs) return;
                this._client.setPref(key, state)
                    .then(() => {
                        this._notify(
                            `${desc} ${state ? 'enabled' : 'disabled'}`);
                        return this._refresh();
                    })
                    .catch(e => {
                        this._notify(`Failed to change ${label}`);
                        console.error('[Tailscale]', e);
                    });
            });
            this.menu.addMenuItem(item);
            return {key, item};
        });

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.menu.addAction('Open Admin Console', () => {
            Gio.AppInfo.launch_default_for_uri(
                'https://login.tailscale.com/admin', null);
        });

        this.connect('clicked', () => this._onToggleClicked());

        this._refresh().catch(e => console.error('[Tailscale]', e));
        this._startPolling();
    }

    _notify(body) {
        if (this._destroyed) return;
        try {
            if (!this._notifSource) {
                this._notifSource = new MessageTray.Source({
                    title: 'Tailscale',
                    iconName: 'network-vpn-symbolic',
                });
                Main.messageTray.add(this._notifSource);
            }
            const notification = new MessageTray.Notification({
                source: this._notifSource,
                title: 'Tailscale',
                body,
            });
            this._notifSource.addNotification(notification);
        } catch (e) {
            console.error('[Tailscale] Notification failed:', e);
        }
    }

    _startPolling() {
        this._pollSourceId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, POLL_INTERVAL_SECONDS, () => {
                this._refresh().catch(e => console.error('[Tailscale]', e));
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopPolling() {
        if (this._pollSourceId !== null) {
            GLib.source_remove(this._pollSourceId);
            this._pollSourceId = null;
        }
    }

    async _onToggleClicked() {
        if (this._toggling) return;
        this._toggling = true;
        try {
            if (this.checked) {
                await this._client.connect();
                this._notify('Connected');
            } else {
                await this._client.disconnect();
                this._notify('Disconnected');
            }

            if (this._delayedRefreshId !== null)
                GLib.source_remove(this._delayedRefreshId);
            this._delayedRefreshId = GLib.timeout_add_seconds(
                GLib.PRIORITY_DEFAULT, 1, () => {
                    this._delayedRefreshId = null;
                    this._refresh().catch(e => console.error('[Tailscale]', e));
                    return GLib.SOURCE_REMOVE;
                });
        } catch (e) {
            this._notify('Connection change failed');
            console.error('[Tailscale] Toggle failed:', e);
        } finally {
            this._toggling = false;
        }
    }

    async _refresh() {
        if (this._destroyed) return;
        try {
            const [status, prefs] = await Promise.all([
                this._client.getStatus(),
                this._client.getPrefs(),
            ]);
            if (this._destroyed) return;
            this._updateUI(status, prefs);
        } catch (e) {
            if (this._destroyed) return;
            this.subtitle = 'Unavailable';
            this.checked = false;
            console.error('[Tailscale] Refresh failed:', e);
        }
    }

    _updateUI(status, prefs) {
        const running = status.BackendState === 'Running';
        this.checked = running;

        if (running) {
            const ip = status.Self?.TailscaleIPs?.[0] ?? 'Connected';
            this.subtitle = ip;
        } else {
            this.subtitle = this._stateLabel(status.BackendState);
        }

        this._updateSwitches(prefs);
        this._updateExitNodes(status);
    }

    _stateLabel(state) {
        const labels = {
            Running: 'Connected',
            Stopped: 'Disconnected',
            NeedsLogin: 'Login required',
            NeedsMachineAuth: 'Approval required',
            Starting: 'Starting...',
        };
        return labels[state] ?? state ?? 'Unknown';
    }

    _updateSwitches(prefs) {
        this._updatingPrefs = true;
        for (const {key, item} of this._switches)
            item.setToggleState(prefs[key] ?? false);
        this._updatingPrefs = false;
    }

    _selectExitNode(nodeId, displayName) {
        this._client.setExitNode(nodeId)
            .then(() => {
                this._notify(`Exit node: ${displayName}`);
                return this._refresh();
            })
            .catch(e => {
                this._notify('Failed to set exit node');
                console.error('[Tailscale]', e);
            });
    }

    _updateExitNodes(status) {
        const activeId = status.ExitNodeStatus?.ID ?? null;
        const myUserId = status.Self?.UserID;

        if (activeId) {
            const activePeer = Object.values(status.Peer ?? {})
                .find(p => p.ID === activeId);
            this._exitNodeSubmenu.label.text =
                `Exit Node: ${activePeer ? nodeName(activePeer) : activeId}`;
        } else {
            this._exitNodeSubmenu.label.text = 'Exit Node: None';
        }

        const ownNodes = [];
        const externalByCountry = new Map();

        for (const peer of Object.values(status.Peer ?? {})) {
            if (!peer.ExitNodeOption || !peer.Online)
                continue;
            if (peer.UserID === myUserId)
                ownNodes.push(peer);
            else {
                const country = peer.Location?.Country ?? 'Other';
                if (!externalByCountry.has(country))
                    externalByCountry.set(country, []);
                externalByCountry.get(country).push(peer);
            }
        }

        ownNodes.sort(sortByName);

        this._exitNodeData = {activeId, ownNodes, externalByCountry};

        if (this._selectedCountry &&
            !externalByCountry.has(this._selectedCountry))
            this._selectedCountry = null;

        if (this._selectedCountry)
            this._showCountryNodes();
        else
            this._showMainList();
    }

    _showMainList() {
        this._exitNodeSubmenu.menu.removeAll();
        const {activeId, ownNodes, externalByCountry} = this._exitNodeData;

        const noneItem = new PopupMenu.PopupMenuItem('None');
        noneItem.setOrnament(
            activeId === null
                ? PopupMenu.Ornament.DOT
                : PopupMenu.Ornament.NONE);
        noneItem.connect('activate', () => {
            this._client.clearExitNode()
                .then(() => {
                    this._notify('Exit node disconnected');
                    return this._refresh();
                })
                .catch(e => {
                    this._notify('Failed to disconnect exit node');
                    console.error('[Tailscale]', e);
                });
        });
        this._exitNodeSubmenu.menu.addMenuItem(noneItem);

        const pinnedOwn = ownNodes
            .filter(n => this._pinned.isNodePinned(n.ID));
        const pinnedCountries = [...externalByCountry.keys()]
            .filter(c => this._pinned.isCountryPinned(c)).sort();

        if (pinnedOwn.length > 0 || pinnedCountries.length > 0) {
            this._exitNodeSubmenu.menu.addMenuItem(
                new PopupMenu.PopupSeparatorMenuItem('Pinned'));

            for (const node of pinnedOwn)
                this._addPinnableNodeItem(node, activeId);

            for (const country of pinnedCountries)
                this._addCountryDrillItem(country, externalByCountry);
        }

        const unpinnedOwn = ownNodes
            .filter(n => !this._pinned.isNodePinned(n.ID));

        if (unpinnedOwn.length > 0) {
            this._exitNodeSubmenu.menu.addMenuItem(
                new PopupMenu.PopupSeparatorMenuItem('Your Nodes'));

            for (const node of unpinnedOwn)
                this._addPinnableNodeItem(node, activeId);
        }

        const unpinnedCountries = [...externalByCountry.keys()]
            .filter(c => !this._pinned.isCountryPinned(c)).sort();

        if (unpinnedCountries.length > 0) {
            this._exitNodeSubmenu.menu.addMenuItem(
                new PopupMenu.PopupSeparatorMenuItem('External'));

            for (const country of unpinnedCountries)
                this._addCountryDrillItem(country, externalByCountry);
        }
    }

    _addCountryDrillItem(country, externalByCountry) {
        const nodes = externalByCountry.get(country) ?? [];
        const isPinned = this._pinned.isCountryPinned(country);
        const prefix = isPinned ? '★ ' : '';
        const item = new PopupMenu.PopupMenuItem(
            `${prefix}${country} (${nodes.length})  ›`);

        // Override activate to drill down without closing the menu
        item.activate = (_event) => {
            this._selectedCountry = country;
            this._showCountryNodes();
        };

        this._exitNodeSubmenu.menu.addMenuItem(item);
    }

    _showCountryNodes() {
        this._exitNodeSubmenu.menu.removeAll();
        const {activeId, externalByCountry} = this._exitNodeData;
        const country = this._selectedCountry;
        const nodes = (externalByCountry.get(country) ?? []).slice();
        nodes.sort(sortByName);

        const backItem = new PopupMenu.PopupMenuItem('\u2190 Back');
        backItem.activate = (_event) => {
            this._selectedCountry = null;
            this._showMainList();
        };
        this._exitNodeSubmenu.menu.addMenuItem(backItem);

        this._exitNodeSubmenu.menu.addMenuItem(
            new PopupMenu.PopupSeparatorMenuItem(country));

        const isPinned = this._pinned.isCountryPinned(country);
        const pinSwitch = new PopupMenu.PopupSwitchMenuItem(
            'Pin Country', isPinned);
        pinSwitch.connect('toggled', () => {
            this._pinned.toggleCountry(country);
        });
        this._exitNodeSubmenu.menu.addMenuItem(pinSwitch);

        this._exitNodeSubmenu.menu.addMenuItem(
            new PopupMenu.PopupSeparatorMenuItem());

        for (const node of nodes) {
            const name = nodeName(node);
            const item = new PopupMenu.PopupMenuItem(name);
            item.setOrnament(
                node.ID === activeId
                    ? PopupMenu.Ornament.DOT
                    : PopupMenu.Ornament.NONE);
            item.connect('activate', () => this._selectExitNode(node.ID, name));
            this._exitNodeSubmenu.menu.addMenuItem(item);
        }
    }

    _addPinnableNodeItem(node, activeId) {
        const name = nodeName(node);
        const isPinned = this._pinned.isNodePinned(node.ID);

        const item = new PopupMenu.PopupMenuItem(name);
        item.label.x_expand = true;

        const pinBtn = new St.Button({
            child: new St.Icon({
                icon_name: isPinned
                    ? 'starred-symbolic' : 'non-starred-symbolic',
                icon_size: 16,
            }),
            style_class: 'tailscale-pin-button',
        });
        pinBtn.connect('clicked', () => {
            const newState = this._pinned.toggleNode(node.ID);
            pinBtn.child.icon_name = newState
                ? 'starred-symbolic' : 'non-starred-symbolic';
        });
        item.add_child(pinBtn);

        item.setOrnament(
            node.ID === activeId
                ? PopupMenu.Ornament.DOT
                : PopupMenu.Ornament.NONE);

        item.connect('activate', () => this._selectExitNode(node.ID, name));

        this._exitNodeSubmenu.menu.addMenuItem(item);
    }

    destroy() {
        this._destroyed = true;
        this._stopPolling();
        if (this._delayedRefreshId !== null) {
            GLib.source_remove(this._delayedRefreshId);
            this._delayedRefreshId = null;
        }
        this._client?.destroy();
        if (this._notifSource) {
            this._notifSource.destroy();
            this._notifSource = null;
        }
        super.destroy();
    }
});

const TailscaleIndicator = GObject.registerClass(
class TailscaleIndicator extends QuickSettings.SystemIndicator {
    _init() {
        super._init();

        this._indicator = this._addIndicator();
        this._indicator.iconName = 'network-vpn-symbolic';
        this._indicator.visible = false;

        this._toggle = new TailscaleToggle();

        this._toggle.bind_property('checked',
            this._indicator, 'visible',
            GObject.BindingFlags.SYNC_CREATE);

        this.quickSettingsItems.push(this._toggle);
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

export default class TailscaleExtension extends Extension {
    enable() {
        this._indicator = new TailscaleIndicator();
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
