import * as THREE from 'three/webgpu'
import { Game } from '../Game.js'
import { clamp, smallestAngle } from '../utilities/maths.js'

const movementKeys = [ 'KeyW', 'KeyA', 'KeyS', 'KeyD' ]

/**
 * Monster NPC
 * Patrol drives the world transform; the embedded clip poses the skeleton.
 * It is a visual-only object: no rigid body, collider or interaction point,
 * therefore it can't interfere with the player's movement, collisions or inputs.
 */
export class MonsterNpc
{
    constructor()
    {
        this.game = Game.getInstance()

        this.settings = {
            targetHeight: 2.2,
            hoverHeight: 0.82,
            bobAmplitude: 0.11,
            bobSpeed: 1.45,
            movingPitch: - 0.15,
            moveSpeed: 1.25,
            manualSpeed: 2.15,
            summonSpeed: 4.8,
            moveBlendEasing: 2.4,
            turnEasing: 3.5,
            leanEasing: 8,
            groundEasing: 2.0,
            wanderRadius: 3.0,
            wanderMinDistance: 1.4,
            idleMinDuration: 4,
            idleMaxDuration: 9
        }

        this.state = 'idle'
        this.mode = 'auto'
        this.keys = new Set()
        this.idleTimer = 1.5 + Math.random() * 2
        this.time = 0
        this.moveBlend = 0
        this.lean = 0
        this.velocity = new THREE.Vector3()
        this.desiredVelocity = new THREE.Vector3()
        this.direction = new THREE.Vector3()
        this.cameraForward = new THREE.Vector3()
        this.cameraRight = new THREE.Vector3()
        this.clothDrag = 0
        this.clothTurn = 0
        this.turnImpulse = 0

        this.groundY = 0
        this.targetGroundY = 0
        this.nextGroundSample = 0
        this.position = new THREE.Vector3()
        this.targetPosition = new THREE.Vector3()
        this.home = new THREE.Vector3()
        this.baseYaw = 0

        this.setVisual()
        this.setHome()
        this.setControls()

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 7)
    }

    setControls()
    {
        window.addEventListener('keydown', (event) =>
        {
            if(event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey
                || event.target?.closest?.('input, textarea, select, [contenteditable], [role="textbox"]')
                || !this.game.player)
                return

            if(event.code === 'KeyY' && !event.repeat)
            {
                if(this.mode === 'auto')
                    this.mode = 'summon'
                else
                {
                    if(this.mode === 'manual')
                        this.game.view.focusPoint.isTracking = true
                    this.mode = 'auto'
                    this.home.copy(this.position)
                    this.state = 'idle'
                    this.idleTimer = 1.3
                }
                this.keys.clear()
            }
            else if(this.mode === 'manual' && movementKeys.includes(event.code))
            {
                event.preventDefault()
                event.stopImmediatePropagation()
                this.keys.add(event.code)
            }
        }, { capture: true })
        window.addEventListener('keyup', (event) => this.keys.delete(event.code))
        window.addEventListener('blur', () => this.keys.clear())
    }

    setVisual()
    {
        const { scene: model, animations } = this.game.resources.monsterModel

        // The animated cloth can extend beyond the model's resting bounds.
        model.traverse((child) =>
        {
            if(child.isMesh)
            {
                child.frustumCulled = false
                const material = child.material
                if(material.normalMap)
                    material.normalScale.multiplyScalar(0.7)
                if(material.map && material.emissive && !material.emissiveMap)
                {
                    // Keep the felt readable under the world's changing colored lighting.
                    material.emissiveMap = material.map
                    material.emissive.setRGB(1, 1, 1)
                    material.emissiveIntensity = 0.32
                }
                if(material.isMeshPhysicalMaterial)
                {
                    material.sheen = 0.16
                    material.sheenColor.set('#dfb678')
                    material.sheenRoughness = 0.8
                }
            }
        })

        // Scale the model to an NPC-ish height
        let box = new THREE.Box3().setFromObject(model)
        const size = box.getSize(new THREE.Vector3())
        model.scale.setScalar(this.settings.targetHeight / Math.max(size.y, 0.0001))

        // Move the model so its bottom sits at y = 0 inside the tilt group
        box = new THREE.Box3().setFromObject(model)
        model.position.y = - box.min.y

        // root (world position) → bob (up/down) → tilt (roll/pitch) → model
        this.root = new THREE.Group()
        this.root.name = 'MonsterNpc'

        this.bob = new THREE.Group()
        this.tilt = new THREE.Group()
        const tiltHeight = this.settings.targetHeight * 0.46
        this.tilt.position.y = tiltHeight
        model.position.y -= tiltHeight

        this.root.add(this.bob)
        this.bob.add(this.tilt)
        this.tilt.add(model)

        this.game.objects.add({
            model: this.root,
            // Keep the GLB's normal and roughness textures for the felt finish.
            updateMaterials: false,
            castShadow: true,
            receiveShadow: false
        })

        this.mixer = new THREE.AnimationMixer(model)
        this.scarf = Array.from({ length: 5 }, (_, i) => model.getObjectByName(`SpiritScarf${i + 1}`))
        this.hem = [ model.getObjectByName('CapeHemLeft'), model.getObjectByName('CapeHemRight') ]
        this.flightActions = {}
        this.flightPose = null
        this.flightMoving = false
        this.flightTurning = false
        this.flightPoseUntil = 0

        const clips = {
            hover: 'Quiet Hover',
            lift: 'Spirit - Lift, Glide and Hover',
            turn: 'Floating Turn'
        }
        for(const [pose, name] of Object.entries(clips))
        {
            const sourceClip = animations?.find(clip => clip.name === name)
            if(!sourceClip)
                continue

            // Steering owns root motion and cloth follows the actual direction of flight.
            const poseClip = sourceClip.clone()
            poseClip.tracks = poseClip.tracks.filter(track => !/^(SpiritRoot|SpiritScarf\d+|CapeHemLeft|CapeHemRight)\./.test(track.name))
            const action = this.mixer.clipAction(poseClip)
            if(pose !== 'hover')
            {
                action.setLoop(THREE.LoopOnce, 1)
                action.clampWhenFinished = true
            }
            this.flightActions[pose] = action
        }
        this.playFlightPose('hover')
    }

    playFlightPose(pose)
    {
        const action = this.flightActions[pose]
        if(!action || this.flightPose === pose)
            return

        const previous = this.flightActions[this.flightPose]
        const fade = 0.24
        action.reset().setEffectiveTimeScale(pose === 'hover' ? 1 : 1.6).setEffectiveWeight(1).play()
        if(previous)
        {
            previous.fadeOut(fade)
            action.fadeIn(fade)
        }
        this.flightPose = pose
        this.flightPoseUntil = this.time + action.getClip().duration / action.getEffectiveTimeScale() - fade
    }

    setHome()
    {
        // Anchor the NPC near the landing spawn so it is visible when the game starts
        const spawn = this.game.respawns.getByName('landing') || this.game.respawns.getDefault()

        this.home.set(spawn.position.x - 5, 0, spawn.position.z - 5)

        this.position.copy(this.home)
        this.targetPosition.copy(this.home)

        this.groundY = this.getGroundHeight(this.home.x, this.home.z)
        this.targetGroundY = this.groundY

        this.baseYaw = Math.atan2(spawn.position.x - this.home.x, spawn.position.z - this.home.z)

        this.root.position.set(this.home.x, this.groundY, this.home.z)
        this.root.rotation.y = this.baseYaw
        this.bob.position.y = this.settings.hoverHeight
    }

    getGroundHeight(x, z)
    {
        const ray = new this.game.RAPIER.Ray(
            { x, y: 20, z },
            { x: 0, y: - 1, z: 0 }
        )
        const hit = this.game.physics.world.castRay(ray, 40, true, this.game.RAPIER.QueryFilterFlags.ONLY_FIXED)

        return hit ? 20 - hit.timeOfImpact : 0.5
    }

    pickTarget()
    {
        const angle = Math.random() * Math.PI * 2
        const radius = this.settings.wanderMinDistance
            + Math.random() * (this.settings.wanderRadius - this.settings.wanderMinDistance)

        const x = this.home.x + Math.cos(angle) * radius
        const z = this.home.z + Math.sin(angle) * radius

        this.targetPosition.set(x, 0, z)
        this.state = 'moving'
    }

    update()
    {
        const delta = this.game.ticker.deltaScaled
        if(delta <= 0)
            return

        this.time += delta
        const ease = rate => 1 - Math.exp(-rate * delta)
        const camera = this.game.view.camera
        camera.getWorldDirection(this.cameraForward)
        this.cameraForward.y = 0
        this.cameraForward.normalize()
        this.cameraRight.set(-this.cameraForward.z, 0, this.cameraForward.x)

        this.desiredVelocity.set(0, 0, 0)
        if(this.mode === 'manual')
        {
            const forward = Number(this.keys.has('KeyW')) - Number(this.keys.has('KeyS'))
            const right = Number(this.keys.has('KeyD')) - Number(this.keys.has('KeyA'))
            this.desiredVelocity.addScaledVector(this.cameraForward, forward)
                .addScaledVector(this.cameraRight, right).normalize().multiplyScalar(this.settings.manualSpeed)
        }
        else
        {
            if(this.mode === 'summon')
                this.targetPosition.copy(this.game.player.position).addScaledVector(this.cameraRight, 2.6)
            else if(this.state === 'idle')
            {
                this.idleTimer -= delta
                if(this.idleTimer <= 0)
                    this.pickTarget()
            }

            if(this.mode === 'summon' || this.state === 'moving')
            {
                this.direction.subVectors(this.targetPosition, this.position)
                this.direction.y = 0
                const distance = this.direction.length()
                if(distance < 0.22 && this.velocity.length() < 0.9)
                {
                    if(this.mode === 'summon')
                    {
                        this.mode = 'manual'
                        // Release any movement key held by the player during the approach.
                        for(const key of movementKeys)
                            this.game.inputs.end(`Keyboard.${key}`)
                    }
                    else
                    {
                        this.state = 'idle'
                        this.idleTimer = this.settings.idleMinDuration
                            + Math.random() * (this.settings.idleMaxDuration - this.settings.idleMinDuration)
                    }
                }
                else if(distance > 0)
                {
                    const speed = this.mode === 'summon' ? this.settings.summonSpeed : this.settings.moveSpeed
                    this.desiredVelocity.copy(this.direction).multiplyScalar(Math.min(speed, distance * 1.8) / distance)
                }
            }
        }

        const previousSpeed = this.velocity.length()
        const requestedSpeed = this.desiredVelocity.length()
        if(this.desiredVelocity.lengthSq() > 0.04)
            this.baseYaw = Math.atan2(this.desiredVelocity.x, this.desiredVelocity.z)
        const yawDelta = smallestAngle(this.root.rotation.y, this.baseYaw)
        const yawStep = yawDelta * ease(this.mode === 'manual' ? 4.8 : this.settings.turnEasing)
        this.root.rotation.y += yawStep

        if(this.mode === 'manual' && requestedSpeed > 0)
        {
            // Tight turns pause travel until the body has turned far enough.
            // Shallower turns keep moving along the current facing, tracing an arc.
            const headingError = Math.abs(yawDelta - yawStep)
            const alignment = 1 - THREE.MathUtils.smoothstep(headingError, 0.15, 1.15)
            const targetSpeed = requestedSpeed * alignment
            const speed = Math.min(targetSpeed, previousSpeed + (requestedSpeed - previousSpeed) * ease(3.8))
            const heading = this.root.rotation.y
            this.velocity.set(Math.sin(heading) * speed, 0, Math.cos(heading) * speed)
        }
        else
            this.velocity.lerp(this.desiredVelocity, ease(this.mode === 'summon' ? 3.5 : 3))
        this.position.addScaledVector(this.velocity, delta)
        const speed = this.velocity.length()
        const acceleration = clamp((speed - previousSpeed) / delta / 8, -1, 1)

        if(this.time >= this.nextGroundSample)
        {
            this.targetGroundY = this.getGroundHeight(this.position.x, this.position.z)
            this.nextGroundSample = this.time + 0.12
        }
        const groundStep = (this.targetGroundY - this.groundY) * ease(this.settings.groundEasing)
        this.groundY += clamp(groundStep, -1.5 * delta, 1.5 * delta)

        this.moveBlend += (clamp(speed / this.settings.manualSpeed, 0, 1) - this.moveBlend) * ease(this.settings.moveBlendEasing)
        const turning = clamp(yawStep / delta / 4.5, -1, 1)
        this.turnImpulse += (turning - this.turnImpulse) * ease(5)
        this.lean += (this.turnImpulse * 0.14 * this.moveBlend - this.lean) * ease(this.settings.leanEasing)

        this.tilt.rotation.z = this.lean
        const pitch = this.settings.movingPitch * this.moveBlend - acceleration * 0.16
        this.tilt.rotation.x += (pitch - this.tilt.rotation.x) * ease(4.5)
        const bob = Math.sin(this.time * this.settings.bobSpeed) * this.settings.bobAmplitude
        const lift = 0.38 * this.moveBlend + 0.12 * Math.max(0, acceleration)
        this.bob.position.y += (this.settings.hoverHeight + lift + bob - this.bob.position.y) * ease(3.5)

        this.clothDrag += (this.moveBlend * 0.42 + acceleration * 0.18 - this.clothDrag) * ease(5)
        this.clothTurn += (this.turnImpulse * this.moveBlend * 0.38 - this.clothTurn) * ease(4)
        this.scarf.forEach((bone, index) =>
        {
            if(!bone)
                return
            const rate = ease(9 - index * 1.55)
            const lift = this.clothDrag * (0.44 - index * 0.045)
            const trail = -this.clothDrag * (0.75 - index * 0.11) + this.clothTurn * (0.24 + index * 0.16)
            bone.rotation.y += (lift - bone.rotation.y) * rate
            bone.rotation.z += (trail - bone.rotation.z) * rate
        })
        this.hem.forEach((bone, index) =>
        {
            if(!bone)
                return
            bone.rotation.x += (-this.clothDrag * (0.34 + index * 0.10) - bone.rotation.x) * ease(5 - index)
            bone.rotation.z += ((index === 0 ? -1 : 1) * this.clothDrag * 0.25 + this.clothTurn * 0.32 - bone.rotation.z) * ease(5 - index)
        })

        const moving = requestedSpeed > 0.2
        const turningInFlight = moving && Math.abs(yawDelta) > 0.55
        if(moving && !this.flightMoving)
            this.playFlightPose('lift')
        else if(turningInFlight && !this.flightTurning)
            this.playFlightPose('turn')
        else if(this.flightPose !== 'hover' && this.time >= this.flightPoseUntil)
            this.playFlightPose('hover')

        this.flightMoving = moving
        this.flightTurning = turningInFlight
        this.mixer.update(delta)
        this.root.position.set(this.position.x, this.groundY, this.position.z)
    }
}
