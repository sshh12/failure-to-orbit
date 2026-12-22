/** The flight screen at its fullest: other pilots, an invitation, and the guide or the docking card, in the words the game uses. */
import { GUIDE_STAGES } from '@/pilot/launchGuide';
import { createDockingCard, createFriendsHud, createGuideCard, type DockingCardView, type FriendsHud, type FriendsView, type GuideCardView, type HudImpl } from '@/ui';

export type CompanyScene = 'launch' | 'docking' | 'orbit';

const nothing = (): void => {};

const GUIDE: Record<'launch' | 'orbit', GuideCardView> = {
  launch: {
    tone: 'warn',
    heading: 'Launch guide',
    stages: GUIDE_STAGES,
    stage: 3,
    title: 'The ship has come apart',
    text: 'Broke up: aerodynamic load at 11 km, 640 m/s. The part you are in has its own engine and can still reach orbit: wait until the SAS has stopped the spin.',
    key: { verb: 'Press', caps: ['Space'] },
    progress: 0.6,
    goals: [],
    again: true,
  },
  orbit: {
    tone: 'done',
    heading: 'Launch guide',
    stages: GUIDE_STAGES,
    stage: 4,
    title: 'You are in orbit',
    text: '197 km by 412 km. You can let go: the ship stays up here by itself.',
    key: null,
    progress: null,
    goals: [
      { id: 'home', title: 'Come home', steps: [
        { text: 'Thrusters on, and point backwards along your path.', keys: ['R', '4'] },
        { text: 'Full power until the periapsis reads 50 km, then cut.', keys: ['Z', 'X'] },
        { text: 'Drop everything below the capsule before the air: fire stages until only the parachutes are left.', keys: ['Space'] },
        { text: 'Stay on retrograde: the heat shield goes first.', keys: ['4'] },
        { text: 'When the chute light turns green, fire the drogues, then the mains.', keys: ['Space'] },
      ] },
      { id: 'meet', title: 'Meet another ship', steps: [{ text: 'Aim at it.', keys: ['B'] }] },
      { id: 'moon', title: 'Reach another world: Moon', steps: [{ text: 'Open the map.', keys: ['M'] }] },
    ],
  },
};

const DOCKING: DockingCardView = {
  title: "Docking with TOMAS-77's ship",
  text: 'Stop here and slide toward the dot with J, L, I and K.',
  tone: 'warn',
  scope: {
    x: 1.4,
    y: 0.6,
    ok: false,
    rows: [
      { label: 'Distance', value: '3.4 m', tone: '' },
      { label: 'Closing', value: '0.24 m/s', tone: 'good' },
      { label: 'Sideways', value: '0.08 m/s', tone: 'caution' },
      { label: 'Angle', value: '2.4°', tone: 'good' },
      { label: 'Roll', value: '11.0°', tone: 'caution' },
    ],
  },
  action: { label: 'Stop docking', title: '' },
};

const friendsView = (scene: CompanyScene): FriendsView => ({
  time: { live: false, label: '3 h 20 min ahead of live' },
  online: 5,
  list: {
    rows: [
      { id: 'a', callsign: 'TOMAS-77', when: 'now', tone: 'now', what: 'Solstice Kestrel · in orbit around Earth · 34 m away', flies: true, targeted: true, meet: null, invited: false },
      { id: 'b', callsign: 'MIRA-204', when: '2 h 40 min behind', tone: 'behind', what: 'Meridian Pelican Heavy · in the atmosphere of Earth', flies: true, targeted: false, meet: 'invite', invited: true },
      { id: 'c', callsign: 'WANDERER-918', when: '3 days 4 h ahead', tone: 'ahead', what: 'Azimuth Pathfinder · in orbit around the Moon', flies: true, targeted: false, meet: 'join', invited: false },
      { id: 'd', callsign: 'IVO', when: '3 h 20 min behind', tone: 'behind', what: 'Solstice Atoll · on the pad at Cape Canaveral', flies: true, targeted: false, meet: 'invite', invited: false },
      { id: 'e', callsign: 'ANA', when: '', tone: 'none', what: 'In the menu', flies: false, targeted: false, meet: null, invited: false },
    ],
    empty: '',
    link: 'https://game.example/?join=PANDA-7',
  },
  prompt: { id: 'q', text: 'WANDERER-918 invites you to their time, 3 days 4 h ahead', yes: 'Join them' },
  phrases: scene === 'orbit' ? { to: 'TOMAS-77', items: ['Hello!', 'Follow me', 'Wait for me', 'Ready to dock', 'Slow down', 'Well done', 'Thank you', 'Goodbye', 'More'].map((text, i) => ({ key: String(i + 1), text })) } : null,
  feed: [
    { id: '1', who: null, text: 'IVO launched a Solstice Atoll from Cape Canaveral' },
    { id: '2', who: 'TOMAS-77', text: 'Ready to dock' },
    { id: '3', who: null, text: 'MIRA-204 jumped ahead to your time' },
    { id: '4', who: 'You', text: 'Hello!' },
  ],
  target:
    scene === 'launch'
      ? null
      : {
          name: "TOMAS-77's Kestrel",
          rows: [
            { label: 'Ahead of the port', value: '3.4 m' },
            { label: 'Off its axis', value: '0.3 m', tone: 'caution' },
            { label: 'Angle off', value: '2.4°', tone: 'good' },
            { label: 'Roll off', value: '11.0°', tone: 'caution' },
            { label: 'Closing', value: '0.24 m/s', tone: 'good' },
            { label: 'Sideways', value: '0.08 m/s', tone: 'good' },
          ],
          ports: { label: 'Line up with its docking port', title: '' },
        },
});

export function createCompany(scene: CompanyScene): { friends: FriendsHud; mount(hud: HudImpl): void } {
  const friends = createFriendsHud({ keys: { list: 'O', accept: 'Y' }, timeRules: [], onList: nothing, onTarget: nothing, onMeet: nothing, onInviteLink: nothing, onAnswer: nothing, onPhrase: nothing, onPhraseTo: nothing, onClearTarget: nothing, onPorts: nothing });
  return {
    friends,
    mount(hud) {
      const guide = createGuideCard({ guideKey: 'H', autopilotKey: 'P', onDismiss: nothing, onAutopilot: nothing, onFlyAgain: nothing });
      const docking = createDockingCard({ key: '=', onAction: nothing });
      guide.root.prepend(docking.root);
      hud.root.append(guide.root, docking.sight);
      guide.show(scene === 'docking' ? GUIDE.orbit : GUIDE[scene]);
      guide.autopilot(scene === 'launch' ? { on: false, label: 'Autopilot to orbit', title: '' } : null);
      docking.show(scene === 'docking' ? DOCKING : null);
      friends.show(friendsView(scene));
    },
  };
}
