import * as THREE from 'three';
import { AI_TACTICS_20, AITacticSpec } from './AIBehaviorDatabase';
import { CombatMoveId } from './CombatLocomotion';
import {
  CombatSystem,
  DamageableTarget,
  FighterRuntime,
} from './CombatSystem';
import { SolidObstacle } from './environment';
import { InteractiveBattlefield } from './InteractiveBattlefield';
import { MovementEngine, MovementStepInput } from './MovementEngine';
import { SkillConfig, SkillEffectType } from './SkillDatabase';
import { ENGINE_TUNING_100 } from './UpgradeCatalog100';

export class AIController {
  private readonly _steer = new THREE.Vector3();
  private readonly _yawRef = { yaw: 0 };
  private movementEngine: MovementEngine | null = null;
  private readonly fighterTactics = new WeakMap<FighterRuntime, AITacticSpec>();

  public setMovementEngine(mgr: MovementEngine) {
    this.movementEngine = mgr;
  }

  public getTacticForFighter(f: FighterRuntime): AITacticSpec {
    return this.fighterTactics.get(f) || AI_TACTICS_20[f.charDef.index % AI_TACTICS_20.length];
  }

  private selectTacticForSituation(
    f: FighterRuntime,
    target: DamageableTarget | null,
    dist: number,
    allTargets: DamageableTarget[],
    battlefield?: InteractiveBattlefield,
  ): AITacticSpec {
    const hpRatio = f.hp / Math.max(1, f.maxHp);

    // 1. Ally Rescue when a nearby teammate is critical (< 35% HP)
    for (let i = 0; i < allTargets.length; i++) {
      const a = allTargets[i];
      if (a.dead || a.team !== f.team || a.id === f.id) continue;
      if (a.hp / Math.max(1, a.maxHp) < 0.35) {
        const dAlly = Math.hypot(a.pos.x - f.pos.x, a.pos.z - f.pos.z);
        if (dAlly < 28) {
          return AI_TACTICS_20[9]; // ally_rescue
        }
      }
    }

    // 2. Trap-Breaker / Evasion when near hazards or traps
    if (battlefield && battlefield.getNearestHazardWarning(f.pos)) {
      return AI_TACTICS_20[16]; // trap_breaker
    }

    // 3. Boss Pack Hunt when engaging a giant Boss
    if (target?.isBoss) {
      return AI_TACTICS_20[12]; // boss_pack_hunt
    }

    // 4. Feigned Retreat or Last Stand Counter when wounded
    if (hpRatio < 0.28 && dist < 12) {
      return hpRatio < 0.16 ? AI_TACTICS_20[19] : AI_TACTICS_20[7]; // last_stand_counter or feigned_retreat
    }

    // 5. Mounted Cavalry Flank when riding a mount/vehicle
    if ((f as FighterRuntime & { activeMountKind?: string | null }).activeMountKind) {
      return AI_TACTICS_20[13]; // mounted_cavalry_flank
    }

    // 6. Ranged / Flying Weapon Kite or Aerial Dive
    const isRanged = f.charDef.combatStyle === 'ranged' || f.charDef.combatStyle === 'magic';
    if (isRanged && dist < 24) {
      return dist < 8 ? AI_TACTICS_20[15] : AI_TACTICS_20[17]; // zigzag_evasion or flying_weapon_kite
    }
    if (!f.grounded || f.movement.isFlying) {
      return AI_TACTICS_20[5]; // aerial_dive_pursuit
    }

    // 7. Squad tactical rotation across Encirclement / Intercept / Pincer / Ambush
    const poolIndices = [0, 1, 2, 3, 4, 6, 8, 10, 11, 14, 18];
    const pickedIdx = poolIndices[(f.charDef.index + Math.floor(f.charDef.index / 2)) % poolIndices.length];
    return AI_TACTICS_20[pickedIdx];
  }

  private buildCombatStrafeInput(
    f: FighterRuntime,
    target: DamageableTarget | null,
    dist: number,
    elapsed: number,
    tactic: AITacticSpec,
    sprint = false,
  ): MovementStepInput {
    if (!target) {
      return { moveX: 0, moveZ: 0, hasInput: false, sprintHeld: false, ascendHeld: false, descendHeld: false };
    }
    const dx = target.pos.x - f.pos.x;
    const dz = target.pos.z - f.pos.z;
    const len = Math.max(0.01, dist);
    const nx = dx / len;
    const nz = dz / len;

    // Orbit direction & tactic-driven flank / zigzag / encirclement offset
    const baseSign = (f.charDef.index % 2 === 0 ? 1 : -1);
    const orbitPhase =
      tactic.id === 'zigzag_evasion'
        ? Math.sin(elapsed * 4.2 + f.charDef.index) >= 0
          ? 1.35
          : -1.35
        : Math.floor(elapsed * 0.55 + f.charDef.index * 0.7) % 2 === 0
          ? baseSign
          : -baseSign;
    const strafeX = -nz * orbitPhase;
    const strafeZ = nx * orbitPhase;

    const isRanged = f.charDef.combatStyle === 'ranged' || f.charDef.combatStyle === 'magic';
    const pref = isRanged
      ? Math.max(6.2, f.charDef.preferredRange)
      : target.isBoss
        ? Math.max(4.6, target.radius + 2.4)
        : Math.max(2.3, f.charDef.preferredRange);
    let radialWeight = 0;
    if (dist < pref * 0.78) radialWeight = -0.68;
    else if (dist > pref * 1.15) radialWeight = 0.78;
    else radialWeight = 0.16;

    if (tactic.id === 'feigned_retreat') radialWeight = -0.75;
    if (tactic.id === 'breakthrough_charge') radialWeight = 0.92;

    const mx = nx * radialWeight + strafeX * 0.88;
    const mz = nz * radialWeight + strafeZ * 0.88;
    const mLen = Math.max(0.01, Math.hypot(mx, mz));
    return {
      moveX: mx / mLen,
      moveZ: mz / mLen,
      hasInput: true,
      sprintHeld: sprint || f.berserkTimer > 0 || tactic.id === 'breakthrough_charge',
      ascendHeld: target.pos.y - f.pos.y > 2.4 || tactic.id === 'aerial_dive_pursuit',
      descendHeld: false,
      faceTargetYaw: Math.atan2(dx, dz),
    };
  }

  private tryPickDynamicCombatMove(
    f: FighterRuntime,
    target: DamageableTarget,
    dist: number,
    combat: CombatSystem,
  ): boolean {
    if (f.combatMove || f.pendingSkill) return false;
    const targetAirborne = target.pos.y - f.pos.y > 2.2;
    const selfAirborne = !f.grounded;
    const hpRatio = f.hp / f.maxHp;
    const combo = ((f.combatMoveComboStep || 1) % 3) + 1;

    const aimPos = target.isBoss && target.headPos ? target.headPos : target.pos;

    // 0. Leaping Boss Head-Stomp ("Đạp Đầu Boss") when rushing a colossal Boss!
    if (target.isBoss && dist < 24 && (f.combatMoveCooldowns['head_stomp'] || 0) <= 0 && Math.random() < 0.45) {
      return combat.startDynamicCombatMove(f, 'head_stomp', aimPos, combo);
    }

    // 1. Instant Counter after dodging!
    if (f.dodgeCounterTimer > 0 && dist < 6.4 && (f.combatMoveCooldowns['counter_attack'] || 0) <= 0) {
      return combat.startDynamicCombatMove(f, 'counter_attack', aimPos, combo);
    }

    // 2. Airborne 3D Combat & Air Chase
    if ((f.movement.isFlying || selfAirborne) && dist < 8.5) {
      if (f.aerialComboStep >= 2 && (f.combatMoveCooldowns['dive_attack'] || 0) <= 0 && Math.random() < 0.25) {
        return combat.startDynamicCombatMove(f, 'dive_attack', aimPos, combo);
      }
      return combat.startDynamicCombatMove(
        f,
        f.movement.isFlying ? 'flying_attack' : 'aerial_combo',
        aimPos,
        combo,
      );
    }
    if ((targetAirborne || (!f.grounded && dist > 6)) && dist < 34 && (f.combatMoveCooldowns['air_chase'] || 0) <= 0) {
      return combat.startDynamicCombatMove(f, 'air_chase', aimPos, combo);
    }

    // 3. Gap Closers & Throwing Weapon Throws (5.8m - 32m) — ZERO Teleport / Xuyên Không!
    if (dist > 5.8 && dist < 32.0) {
      const gapMoves: CombatMoveId[] = ['dash_slash', 'air_chase', 'flying_attack', 'grapple_attack', 'sliding_attack', 'weapon_throw'];
      const avail = gapMoves.filter((id) => (f.combatMoveCooldowns[id] || 0) <= 0);
      if (avail.length > 0 && Math.random() < 0.72) {
        const picked = avail[Math.floor(Math.random() * avail.length)];
        return combat.startDynamicCombatMove(f, picked, aimPos, combo);
      }
    }

    // 4. Close-Quarters Agile & Acrobatic Combat (<= 6.4m)
    if (dist <= 6.4) {
      const closePool: CombatMoveId[] = [
        'running_slash',
        'dual_side_sweep',
        'overhead_flurry_5',
        'jump_attack',
        'backflip_attack',
        'spin_attack',
        'side_dodge_strike',
        'multi_dir_attack',
        'ground_slam',
      ];
      if (f.berserkTimer > 0 || f.heatScore > 20 || hpRatio < 0.65) {
        closePool.push('ultimate_movement_combo');
      }
      const avail = closePool.filter((id) => (f.combatMoveCooldowns[id] || 0) <= 0);
      if (avail.length > 0) {
        const picked = avail[Math.floor(Math.random() * avail.length)];
        return combat.startDynamicCombatMove(f, picked, target.pos, combo);
      }
    }

    return false;
  }

  public chooseBestSkill(fighter: FighterRuntime, target: DamageableTarget, dist: number): SkillConfig {
    const hpRatio = fighter.hp / fighter.maxHp;
    const ready: SkillConfig[] = [];

    for (let i = 0; i < fighter.skills.length; i++) {
      const sk = fighter.skills[i];
      if (fighter.cooldowns[i] <= 0 && fighter.mp >= sk.mpCost) {
        ready.push(sk);
      }
    }

    if (hpRatio < 0.38) {
      const shield = ready.find((s) => s.effect === 'shield' || s.category9 === 'defensive');
      if (shield && fighter.shieldTimer <= 0) return shield;
      const drain = ready.find((s) => s.effect === 'lifesteal' && dist <= s.castRange);
      if (drain) return drain;
      const counter = ready.find((s) => s.effect === 'counter');
      if (counter && fighter.counterTimer <= 0 && dist < 5.5) return counter;
      const stealth = ready.find((s) => s.effect === 'stealth');
      if (stealth && fighter.stealthTimer <= 0) return stealth;
    }

    if ((hpRatio < 0.65 || target.isBoss) && fighter.transformTimer <= 0) {
      const transforms = ready.filter((s) => s.category9 === 'transformation' || s.effect === 'transform');
      if (transforms.length > 0 && Math.random() < 0.48) {
        return transforms[Math.floor(Math.random() * transforms.length)];
      }
    }

    const summons = ready.filter(
      (s) => (s.category9 === 'summoning' || s.category9 === 'internal_energy') && dist <= s.castRange + 3,
    );
    if (summons.length > 0 && Math.random() < 0.28) {
      return summons[Math.floor(Math.random() * summons.length)];
    }

    if (dist < 6.5 && Math.random() < 0.38) {
      const ccPool = ready.filter(
        (s) =>
          s.category9 === 'cc_support' ||
          s.effect === 'timeFreeze' ||
          s.effect === 'reverseGravity' ||
          s.effect === 'counter',
      );
      if (ccPool.length > 0) return ccPool[Math.floor(Math.random() * ccPool.length)];
    }

    if (dist > 8.5 || dist > fighter.charDef.preferredRange + 2.4) {
      const rangedPool = ready.filter(
        (s) =>
          (s.category === 'ranged' || s.projectileSpeed > 0 || s.castRange >= 12 || s.category9 === 'aoe') &&
          dist <= s.castRange + 2.5,
      );
      if (rangedPool.length > 0 && (dist > 9.5 || Math.random() < 0.78)) {
        const longRange = rangedPool.filter((s) => s.slot > 220 || s.projectileSpeed > 0);
        const pool = longRange.length > 0 && Math.random() < 0.72 ? longRange : rangedPool;
        return pool[Math.floor(Math.random() * pool.length)];
      }

      const gap = ready.filter(
        (s) => (s.animType === 'flyDive' || s.animType === 'slide') && dist <= s.castRange + 3,
      );
      if (gap.length > 0) return gap[Math.floor(Math.random() * gap.length)];
    }

    const ults = ready.filter((s) => (s.category9 === 'ultimate' || s.category === 'ultimate') && dist <= s.castRange);
    if (ults.length > 0 && (target.hp > fighter.attackPower * 1.5 || target.isBoss) && Math.random() < 0.45) {
      return ults[Math.floor(Math.random() * ults.length)];
    }

    const inRange = ready.filter(
      (s) => s.slot > 1 && dist <= s.castRange && s.category !== 'defense' && s.effect !== 'stealth',
    );
    if (inRange.length > 0) {
      const aoeOrSpecial = inRange.filter((s) => s.slot > 220 || s.slot > 30);
      const pool = aoeOrSpecial.length > 0 && Math.random() < 0.78 ? aoeOrSpecial : inRange;
      return pool[Math.floor(Math.random() * pool.length)];
    }

    return fighter.skills[0];
  }

  public updateFighterAI(
    f: FighterRuntime,
    dt: number,
    elapsed: number,
    allTargets: DamageableTarget[],
    combat: CombatSystem,
    arenaRadius: number,
    obstacles: SolidObstacle[],
    applyDamageFn: (
      targetId: string,
      rawAmount: number,
      knockDir: THREE.Vector3,
      knockForce: number,
      effect: SkillEffectType,
      isCrit: boolean,
      attacker: FighterRuntime,
    ) => boolean,
    battlefield?: InteractiveBattlefield,
  ) {
    if (f.dead) {
      f.aiState = 'DEFEAT';
      f.animState = 'death';
      f.animTimer += dt;
      combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 0, undefined, allTargets, applyDamageFn);
      return;
    }

    if (f.stunTimer > 0) {
      f.pendingSkill = null;
      f.combatMove = null;
      f.animState = 'stun';
      f.animTimer += dt;
      combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 0, undefined, allTargets, applyDamageFn);
      return;
    }

    // Find valid living opponent across wide map + compute anti-clumping ally separation
    let target: DamageableTarget | null = null;
    if (f.targetId) {
      for (let i = 0; i < allTargets.length; i++) {
        const cand = allTargets[i];
        if (cand.id === f.targetId && !cand.dead) {
          target = cand;
          break;
        }
      }
    }
    if (f.targetId && !target) {
      f.movement.pursuitActive = false;
      f.movement.pursuitTimer = 0;
      f.aiPhase = 'CLASH';
    }
    let allySepX = 0;
    let allySepZ = 0;
    f.aiDecisionTimer -= dt;
    const needTargetPick = !target || f.aiDecisionTimer <= 0;
    const sepRadiusSq = 11.56; // 3.4 * 3.4
    if (needTargetPick) {
      f.aiDecisionTimer = 0.48 + Math.random() * 0.25;
      let bestScore = Infinity;
      let chosen: DamageableTarget | null = null;
      for (let i = 0; i < allTargets.length; i++) {
        const cand = allTargets[i];
        if (cand.dead) continue;
        const dx = f.pos.x - cand.pos.x;
        const dz = f.pos.z - cand.pos.z;
        const dSq = dx * dx + dz * dz;
        if (cand.team === f.team) {
          if (cand.id !== f.id && dSq < sepRadiusSq && dSq > 0.0001) {
            const d = Math.sqrt(dSq);
            const push = (3.4 - d) / 3.4;
            allySepX += (dx / d) * push;
            allySepZ += (dz / d) * push;
          }
          continue;
        }
        if (cand.isStealthed && dSq > 42.25) continue;
        const d = Math.sqrt(dSq);
        const woundedBias = cand.hp / Math.max(1, cand.maxHp) < 0.35 ? -6.0 : 0;
        const bossBias = cand.isBoss ? -5.0 : cand.team === 'monster' ? -2.0 : 0;
        const score = d + bossBias + woundedBias;
        if (score < bestScore) {
          bestScore = score;
          chosen = cand;
        }
      }
      if (chosen && chosen.id !== f.targetId && Math.random() < 0.22) {
        combat['callbacks']?.onFighterBanter?.(f, 'engage');
      }
      target = chosen;
      f.targetId = chosen ? chosen.id : null;
    } else {
      for (let i = 0; i < allTargets.length; i++) {
        const cand = allTargets[i];
        if (cand.dead || cand.team !== f.team || cand.id === f.id) continue;
        const dx = f.pos.x - cand.pos.x;
        const dz = f.pos.z - cand.pos.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < sepRadiusSq && dSq > 0.0001) {
          const d = Math.sqrt(dSq);
          const push = (3.4 - d) / 3.4;
          allySepX += (dx / d) * push;
          allySepZ += (dz / d) * push;
        }
      }
    }

    const distToTarget = target ? Math.hypot(target.pos.x - f.pos.x, target.pos.z - f.pos.z) : 999;
    const tactic = this.selectTacticForSituation(f, target, distToTarget, allTargets, battlefield);
    this.fighterTactics.set(f, tactic);

    // Trap-Breaker & Reactive Hazard Avoidance
    let trapAvoidX = 0;
    let trapAvoidZ = 0;
    if (battlefield) {
      const warn = battlefield.getNearestHazardWarning(f.pos);
      if (warn) {
        // AI tries to destroy breakable traps or sidestep hazards
        if (Math.random() < 0.35) {
          battlefield.hitTrapOrStructureAt(f.pos, f.attackPower * 0.9, f.team);
        }
        const sideSign = f.charDef.index % 2 === 0 ? 1 : -1;
        trapAvoidX = sideSign * 0.85;
        trapAvoidZ = -sideSign * 0.55;
      }
    }

    // Reactive Agile Evasion (Backflip / Side Dodge / Aerial Evasion / Dodge Roll)
    if (f.hitStunTimer > 0 && !f.pendingSkill && !f.combatMove && f.aiState !== 'DODGE' && Math.random() < 0.14) {
      if (target && !f.grounded && (f.combatMoveCooldowns['aerial_evasion'] || 0) <= 0) {
        combat.startDynamicCombatMove(f, 'aerial_evasion', target.pos, 1);
      } else if (target && (f.combatMoveCooldowns['backflip_attack'] || 0) <= 0) {
        combat.startDynamicCombatMove(f, 'backflip_attack', target.pos, 1);
      } else if (target && (f.combatMoveCooldowns['side_dodge_strike'] || 0) <= 0) {
        combat.startDynamicCombatMove(f, 'side_dodge_strike', target.pos, 1);
      } else {
        f.aiState = 'DODGE';
        f.aiTimer = 0.3;
        f.invulnTimer = 0.32;
        combat.notifyDodgeWindow(f, 0.95);
        f.dodgeDir.set(-Math.sin(f.yaw), 0, -Math.cos(f.yaw));
      }
    }

    // Active Skill Cast Execution (NEVER freezes leg movement — keeps strafing while casting!)
    if (f.pendingSkill) {
      f.castTimer += dt;
      f.animTimer += dt;
      if (!f.castHitFired && f.castTimer >= f.pendingSkill.castTime && f.flyTimer <= 0) {
        f.castHitFired = true;
        combat.executeSkillImpact(f, f.pendingSkill, allTargets, applyDamageFn);
        if (battlefield) {
          battlefield.hitTrapOrStructureAt(f.pos, f.attackPower * 1.3, f.team);
        }
      }
      if (f.castTimer >= f.pendingSkill.castTime + 0.24 && f.flyTimer <= 0 && !f.divePending) {
        f.pendingSkill = null;
      }
      const strafeInput = this.buildCombatStrafeInput(f, target, distToTarget, elapsed, tactic, false);
      combat.stepFighterPhysics(
        f,
        dt,
        elapsed,
        arenaRadius,
        obstacles,
        strafeInput.hasInput ? 0.9 : 0,
        strafeInput,
        allTargets,
        applyDamageFn,
      );
      return;
    }

    // Dodge Roll Execution
    if (f.aiState === 'DODGE') {
      f.aiTimer -= dt;
      f.animState = 'dodge';
      f.animTimer += dt;
      if (f.aiTimer <= 0) {
        f.aiState = 'SEARCH_TARGET';
      }
      const dodgeMove: MovementStepInput = {
        moveX: f.dodgeDir.x,
        moveZ: f.dodgeDir.z,
        hasInput: true,
        sprintHeld: true,
        ascendHeld: false,
        descendHeld: false,
      };
      combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 1, dodgeMove, allTargets, applyDamageFn);
      return;
    }

    // Block Stance
    if (f.aiState === 'BLOCK') {
      f.aiTimer -= dt;
      f.animState = 'block';
      f.animTimer += dt;
      if (f.aiTimer <= 0) {
        f.aiState = 'SEARCH_TARGET';
      }
      const strafeInput = this.buildCombatStrafeInput(f, target, distToTarget, elapsed, tactic, false);
      combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 0.4, strafeInput, allTargets, applyDamageFn);
      return;
    }

    if (!target) {
      f.movement.pursuitActive = false;
      f.movement.pursuitTimer = 0;
      f.movement.isFlying = false;
      const distHome = Math.hypot(f.spawnPos.x - f.pos.x, f.spawnPos.z - f.pos.z);
      if (distHome > 6) {
        f.aiState = 'IDLE';
        const dx = f.spawnPos.x - f.pos.x;
        const dz = f.spawnPos.z - f.pos.z;
        f.yaw = Math.atan2(dx, dz);
        const homeInput: MovementStepInput = {
          moveX: dx / distHome,
          moveZ: dz / distHome,
          hasInput: true,
          sprintHeld: false,
          ascendHeld: false,
          descendHeld: false,
        };
        f.animTimer += dt;
        combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 0.55, homeInput, allTargets, applyDamageFn);
      } else {
        f.aiState = 'VICTORY';
        f.animState = 'victory';
        f.animTimer += dt;
        combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 0, undefined, allTargets, applyDamageFn);
      }
      return;
    }

    const dx = target.pos.x - f.pos.x;
    const dz = target.pos.z - f.pos.z;
    const dist = distToTarget;
    const desiredYaw = Math.atan2(dx, dz);
    const hpRatio = f.hp / f.maxHp;

    // -------------------------------------------------------------------------
    // Autonomous 3-Phase High-Speed Combat Loop: CLASH <-> BREAKAWAY <-> PURSUIT
    // -------------------------------------------------------------------------
    // Immediately snap out of breakaway if knocked far apart so fighters ALWAYS rush back into combat!
    if (f.knockSlideTimer > 0.05 || (dist > 9.5 && f.aiPhase === 'BREAKAWAY' && f.aiPhaseTimer < 0.8)) {
      f.aiPhase = 'PURSUIT';
      f.aiPhaseTimer = 4.5;
    }

    f.aiPhaseTimer -= dt;
    if (f.aiPhase === 'CLASH') {
      if (
        f.movement.isFlying &&
        dist < 7.5 &&
        target.pos.y - f.pos.y < 2.2 &&
        f.movement.spiralTimer <= 0 &&
        f.movement.worldTravelTimer <= 0 &&
        f.movement.hoverTimer <= 0 &&
        f.movement.flightBurstTimer <= 0
      ) {
        f.movement.isFlying = false;
      }

      if (dist > 8.8) {
        f.aiPhase = 'PURSUIT';
        f.aiPhaseTimer = 4.8;
      } else if (f.aiPhaseTimer <= 0 && dist < 14 && Math.random() < 0.35) {
        f.aiPhase = 'BREAKAWAY';
        f.aiPhaseTimer =
          ENGINE_TUNING_100.breakawayDurationMinSec +
          Math.random() * (ENGINE_TUNING_100.breakawayDurationMaxSec - ENGINE_TUNING_100.breakawayDurationMinSec);
        if (!f.combatMove && (f.combatMoveCooldowns['backflip_attack'] || 0) <= 0) {
          combat.startDynamicCombatMove(f, 'backflip_attack', target.pos, 1);
        }
        if (this.movementEngine) {
          let outX = -dx / Math.max(0.01, dist);
          let outZ = -dz / Math.max(0.01, dist);
          const radial = Math.hypot(f.pos.x, f.pos.z);
          if (radial > arenaRadius * 0.72) {
            outX = outX * 0.35 - (f.pos.x / radial) * 0.85;
            outZ = outZ * 0.35 - (f.pos.z / radial) * 0.85;
          } else {
            const sideAng = (f.charDef.index % 2 === 0 ? 1 : -1) * 0.42;
            const cA = Math.cos(sideAng);
            const sA = Math.sin(sideAng);
            const rx = outX * cA - outZ * sA;
            const rz = outX * sA + outZ * cA;
            outX = rx;
            outZ = rz;
          }
          const ol = Math.max(0.01, Math.hypot(outX, outZ));
          f.dodgeDir.set(outX / ol, 0, outZ / ol);
          f.yaw = Math.atan2(f.dodgeDir.x, f.dodgeDir.z);
          this._yawRef.yaw = f.yaw;
          const tHint = { id: target.id, name: target.name, pos: target.pos, radius: target.radius };
          const roll = Math.random();
          if (roll < 0.38 && f.movement.cooldowns[8] <= 0) {
            this.movementEngine.executeMovementSkill(f.movement, 'lightning_dash', f.pos, this._yawRef, obstacles, tHint);
          } else if (roll < 0.65 && f.movement.cooldowns[2] <= 0) {
            this.movementEngine.executeMovementSkill(f.movement, 'super_jump', f.pos, this._yawRef, obstacles, tHint);
          } else if (f.movement.cooldowns[14] <= 0) {
            this.movementEngine.executeMovementSkill(f.movement, 'spiral_flight', f.pos, this._yawRef, obstacles, tHint);
          } else if (f.movement.cooldowns[18] <= 0) {
            this.movementEngine.executeMovementSkill(f.movement, 'world_travel', f.pos, this._yawRef, obstacles, tHint);
          } else if (f.movement.cooldowns[0] <= 0) {
            this.movementEngine.executeMovementSkill(f.movement, 'super_speed', f.pos, this._yawRef, obstacles, tHint);
          }
        }
      }
    } else if (f.aiPhase === 'BREAKAWAY') {
      if (
        f.aiPhaseTimer <= 0 ||
        dist >= 11.5 ||
        (dist >= 8.5 && Math.random() < 0.14)
      ) {
        f.aiPhase = 'PURSUIT';
        f.aiPhaseTimer = 5.0;
        f.yaw = desiredYaw;
      } else {
        f.aiState = 'RETREAT';
        let escX = f.dodgeDir.x;
        let escZ = f.dodgeDir.z;
        const radial = Math.hypot(f.pos.x, f.pos.z);
        if (radial > arenaRadius * 0.8) {
          escX = -f.pos.x / radial;
          escZ = -f.pos.z / radial;
          f.dodgeDir.set(escX, 0, escZ);
        }
        if (this.movementEngine && dist < 9.5) {
          this._yawRef.yaw = Math.atan2(escX, escZ);
          if (f.movement.cooldowns[8] <= 0 && Math.random() < 0.14) {
            this.movementEngine.executeMovementSkill(f.movement, 'lightning_dash', f.pos, this._yawRef, obstacles);
          } else if (f.movement.cooldowns[14] <= 0 && dist < 32 && Math.random() < 0.08) {
            this.movementEngine.executeMovementSkill(f.movement, 'spiral_flight', f.pos, this._yawRef, obstacles);
          } else if (f.movement.cooldowns[0] <= 0) {
            this.movementEngine.executeMovementSkill(f.movement, 'super_speed', f.pos, this._yawRef, obstacles);
          }
        }
        const breakawayInput: MovementStepInput = {
          moveX: escX,
          moveZ: escZ,
          hasInput: true,
          sprintHeld: true,
          ascendHeld: f.movement.isFlying && f.pos.y < 14,
          descendHeld: false,
        };
        f.animTimer += dt;
        combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 1, breakawayInput, allTargets, applyDamageFn);
        return;
      }
    } else if (f.aiPhase === 'PURSUIT') {
      if (dist <= 6.2 || f.aiPhaseTimer <= 0) {
        f.aiPhase = 'CLASH';
        f.aiPhaseTimer =
          ENGINE_TUNING_100.breakawayMinIntervalSec +
          Math.random() * (ENGINE_TUNING_100.breakawayMaxIntervalSec - ENGINE_TUNING_100.breakawayMinIntervalSec);
      }
    }

    // Tactical Retreat / Feigned Kite for Critical Low HP
    if (hpRatio < 0.2 && dist < 5.5) {
      f.aiState = 'RETREAT';
      const len = Math.max(0.01, dist);
      if (Math.random() < 0.08 && !f.combatMove) {
        combat.startDynamicCombatMove(f, 'backflip_attack', target.pos, 1);
      }
      const retreatInput: MovementStepInput = {
        moveX: -dx / len,
        moveZ: -dz / len,
        hasInput: true,
        sprintHeld: true,
        ascendHeld: false,
        descendHeld: false,
      };
      f.animTimer += dt;
      combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 1, retreatInput, allTargets, applyDamageFn);
      return;
    }

    // Active Combat: mix Dynamic Combat Moves + Skills while strafing/flanking
    const strafeInput = this.buildCombatStrafeInput(f, target, dist, elapsed, tactic, dist > 6);
    const chosenSkill = this.chooseBestSkill(f, target, dist);
    const engageRange = Math.max(chosenSkill.castRange, f.charDef.preferredRange);

    if (f.aiPhase !== 'PURSUIT' && !f.combatMove && dist <= Math.max(6.4, chosenSkill.castRange + target.radius * 0.6)) {
      if (this.movementEngine && !f.grounded && f.movement.jumpCount < f.movement.profile.maxJumps && Math.random() < 0.14) {
        this._yawRef.yaw = f.yaw;
        this.movementEngine.executeMovementSkill(f.movement, 'multi_jump', f.pos, this._yawRef, obstacles, {
          id: target.id,
          name: target.name,
          pos: target.pos,
          radius: target.radius,
        });
        f.yaw = this._yawRef.yaw;
      }

      if (chosenSkill.slot === 1 || Math.random() < 0.58) {
        if (this.tryPickDynamicCombatMove(f, target, dist, combat)) {
          f.aiState = 'ATTACK';
          f.animTimer += dt;
          if (battlefield) battlefield.hitTrapOrStructureAt(f.pos, f.attackPower * 0.85, f.team);
          combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 1, strafeInput, allTargets, applyDamageFn);
          return;
        }
      }

      if (dist <= chosenSkill.castRange + target.radius * 0.6) {
        const aimPos = target.isBoss && target.headPos ? target.headPos : target.pos;
        f.aiState = chosenSkill.slot === 1 ? 'ATTACK' : 'CAST_SKILL';
        combat.startSkillCast(f, chosenSkill, aimPos);
        f.animTimer += dt;
        combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 1, strafeInput, allTargets, applyDamageFn);
        return;
      }
    }

    // Mid-range dynamic gap-closers & aerial leaps while pursuing back into combat
    if (dist > 5.8 && dist < 36 && !f.combatMove && Math.random() < 0.28) {
      this.tryPickDynamicCombatMove(f, target, dist, combat);
    }

    // Approach or High-Speed Long-Range Pursuit with Tactic Flanking Angle (Encirclement / Pincer / Zigzag)
    f.aiState = dist > engageRange * 1.35 ? 'CHASE' : 'APPROACH';
    let moveInput: MovementStepInput | undefined;
    if (this.movementEngine) {
      this._yawRef.yaw = f.yaw;
      const tHint = { id: target.id, name: target.name, pos: target.pos, radius: target.radius };
      moveInput = this.movementEngine.computePursuitSteering(
        f.movement,
        f.pos,
        this._yawRef,
        tHint,
        obstacles,
        dt,
        dist > 6.5 || f.aiPhase === 'PURSUIT',
      );
      f.yaw = this._yawRef.yaw;
      if (dist > 11 && f.movement.cooldowns[15] <= 0 && !f.movement.pursuitActive) {
        this.movementEngine.executeMovementSkill(f.movement, 'hunter_pursuit', f.pos, this._yawRef, obstacles, tHint);
      } else if (dist > 9 && f.movement.cooldowns[0] <= 0 && f.movement.superSpeedTimer <= 0) {
        this.movementEngine.executeMovementSkill(f.movement, 'super_speed', f.pos, this._yawRef, obstacles, tHint);
      } else if (dist > 8 && f.movement.grounded && f.movement.cooldowns[2] <= 0 && Math.random() < 0.14) {
        this.movementEngine.executeMovementSkill(f.movement, 'super_jump', f.pos, this._yawRef, obstacles, tHint);
      } else if (dist > 10 && f.movement.cooldowns[1] <= 0 && Math.random() < 0.06) {
        this.movementEngine.executeMovementSkill(f.movement, 'free_flight', f.pos, this._yawRef, obstacles, tHint);
        if (f.movement.isFlying) {
          f.movement.flightBurstTimer = 3.4;
          f.movement.vy = Math.max(f.movement.vy, 11.5);
        }
      } else if (dist > 12 && f.movement.cooldowns[14] <= 0 && Math.random() < 0.05) {
        this.movementEngine.executeMovementSkill(f.movement, 'spiral_flight', f.pos, this._yawRef, obstacles, tHint);
      }
      if (
        f.movement.isFlying &&
        dist < 6.8 &&
        target.pos.y - f.pos.y < 1.5 &&
        f.movement.flightBurstTimer <= 0 &&
        f.movement.spiralTimer <= 0
      ) {
        f.movement.isFlying = false;
      }
    } else {
      this._steer.set(dx / Math.max(0.01, dist), 0, dz / Math.max(0.01, dist));
      const sideAngle = ((f.charDef.index % 3) - 1) * 0.28;
      const cosA = Math.cos(sideAngle);
      const sinA = Math.sin(sideAngle);
      const sx = this._steer.x * cosA - this._steer.z * sinA;
      const sz = this._steer.x * sinA + this._steer.z * cosA;
      moveInput = {
        moveX: sx,
        moveZ: sz,
        hasInput: true,
        sprintHeld: dist > engageRange * 1.3,
        ascendHeld: false,
        descendHeld: false,
      };
    }

    // Apply Encirclement / Pincer / Zigzag lateral flank vector + ally anti-clumping + trap avoidance
    if (moveInput) {
      let flankAngle = 0;
      if (tactic.id === 'encirclement_4dir' || tactic.id === 'boss_pack_hunt') {
        flankAngle = ((f.charDef.index % 4) - 1.5) * 0.48;
      } else if (tactic.id === 'rear_ambush' || tactic.id === 'squad_pincer' || tactic.id === 'mounted_cavalry_flank') {
        flankAngle = (f.charDef.index % 2 === 0 ? 1 : -1) * 0.55;
      } else if (tactic.id === 'zigzag_evasion') {
        flankAngle = Math.sin(elapsed * 4.5 + f.charDef.index) * 0.65;
      }
      if (flankAngle !== 0 && dist > 6) {
        const c = Math.cos(flankAngle);
        const s = Math.sin(flankAngle);
        const rx = moveInput.moveX * c - moveInput.moveZ * s;
        const rz = moveInput.moveX * s + moveInput.moveZ * c;
        moveInput.moveX = rx;
        moveInput.moveZ = rz;
      }
      const mx = moveInput.moveX + allySepX * 0.65 + trapAvoidX;
      const mz = moveInput.moveZ + allySepZ * 0.65 + trapAvoidZ;
      const mLen = Math.hypot(mx, mz);
      if (mLen > 0.01) {
        moveInput.moveX = mx / mLen;
        moveInput.moveZ = mz / mLen;
        moveInput.hasInput = true;
      }
    }

    f.animTimer += dt;
    combat.stepFighterPhysics(f, dt, elapsed, arenaRadius, obstacles, 1, moveInput, allTargets, applyDamageFn);
  }
}
