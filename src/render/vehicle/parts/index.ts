/** Registers every part generator. Import this module once before calling `generatePart`. */
import { capsuleApexCover, capsuleMouldline } from './capsule';
import { dockAdapter, dockPort, moduleHab, moduleService, rcsQuad } from './dock';
import { engineLiquid } from './engine';
import { landerAscent, landerDescent, landerLegs } from './lander';
import { fairingPetals, lesTower } from './payload';
import { probeBus } from './probe';
import { structureThrust, structureTruss } from './cruiser';
import { registerGenerator } from './registry';
import { stageTank } from './stage';
import { motorPack, padClamp, rcsPod, stageInterstage, stageRing } from './structures';

registerGenerator('stage.tank', stageTank);
registerGenerator('engine.liquid', engineLiquid);
registerGenerator('stage.interstage', stageInterstage);
registerGenerator('stage.ring', stageRing);
registerGenerator('motor.pack', motorPack);
registerGenerator('rcs.pod', rcsPod);
registerGenerator('pad.clamp', padClamp);
registerGenerator('capsule.mouldline', capsuleMouldline);
registerGenerator('capsule.apexCover', capsuleApexCover);
registerGenerator('lander.descent', landerDescent);
registerGenerator('lander.ascent', landerAscent);
registerGenerator('lander.legs', landerLegs);
registerGenerator('fairing.petals', fairingPetals);
registerGenerator('les.tower', lesTower);
registerGenerator('dock.port', dockPort);
registerGenerator('dock.adapter', dockAdapter);
registerGenerator('rcs.quad', rcsQuad);
registerGenerator('module.service', moduleService);
registerGenerator('module.hab', moduleHab);
registerGenerator('probe.bus', probeBus);
registerGenerator('structure.thrust', structureThrust);
registerGenerator('structure.truss', structureTruss);

export { canBeDrawn, generatePart, generatorIds, hasGenerator, registerGenerator } from './registry';
export type { GenContext, PartAnim, PartGenerator, PartLight, PartModel, PartVisual, PoseInput, PoseOpts, PoseSink } from './types';
export { NEUTRAL_ANIM } from './types';
