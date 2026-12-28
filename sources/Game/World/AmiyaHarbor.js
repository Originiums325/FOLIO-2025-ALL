import * as THREE from 'three/webgpu'
import { Game } from '../Game.js'
import { InteractivePoints } from '../InteractivePoints.js'

/**
 * 港口码头：程序化木码头 + NPC「Amiya」
 * - 码头用几何体拼出来（木板甲板 / 支撑桩 / 系船柱 / 灯柱 / 货箱 / 集装箱 / 栏杆），不依赖外部素材
 * - NPC 双模型（Walk / Standing Posing）自动归一化到 1.68m，在港口周边随机走动并避开水面
 * - 纯视觉装饰，不参与物理；位置在港口附近靠海一侧
 */
export class AmiyaHarbor
{
    constructor()
    {
        this.game = Game.getInstance()

        // 甲板顶面高度（水面约 -0.3，抬高一点避免穿模）
        this.deckHeight = 0.72

        // 甲板范围（group 局部坐标）：沿 x 长 22m、沿 z 宽 9m
        // 世界坐标 = 局部 + (72, 0, -62)：x 64~86、z -67~-58
        // 东端（x 86）伸进海里，方便在尽头停船
        this.deckRect = { minX: - 8, maxX: 14, minZ: - 5, maxZ: 4 }

        this.group = new THREE.Group()
        this.group.position.set(72, 0, - 62)

        // 每种材质必须给唯一 name：材质系统按 name 缓存转换，name 重复（默认空串）
        // 会被并成同一种颜色，导致整座码头失去配色
        this.materials = {
            plank: new THREE.MeshStandardMaterial({ name: 'amiyaHarborPlank', color: '#a07445', roughness: 0.88, flatShading: true }),
            plankDark: new THREE.MeshStandardMaterial({ name: 'amiyaHarborPlankDark', color: '#7c5730', roughness: 0.92, flatShading: true }),
            pile: new THREE.MeshStandardMaterial({ name: 'amiyaHarborPile', color: '#4b3520', roughness: 0.95, flatShading: true }),
            metal: new THREE.MeshStandardMaterial({ name: 'amiyaHarborMetal', color: '#37424c', roughness: 0.45, metalness: 0.7, flatShading: true }),
            container: new THREE.MeshStandardMaterial({ name: 'amiyaHarborContainer', color: '#1f4f6b', roughness: 0.6, metalness: 0.35 }),
            lamp: new THREE.MeshStandardMaterial({ name: 'amiyaHarborLamp', color: '#ffe6b0', emissive: '#ffd9a0', emissiveIntensity: 1.6 }),
        }

        this.buildDeck()
        this.buildRamp()
        this.buildPiles()
        this.buildRails()
        this.buildBollards()
        this.buildLamps()
        this.buildCargo()
        this.buildBoat()
        this.buildPhysics()
        this.buildNpc()
        this.buildBoardPoint()

        this.game.objects.add({ model: this.group })
    }

    // 甲板：沿 x 铺满 22m、沿 z 9m，东端伸进海里
    buildDeck()
    {
        const { minX, maxX, minZ, maxZ } = this.deckRect
        const width = maxX - minX
        const depth = maxZ - minZ
        const centerZ = (minZ + maxZ) / 2

        const plankWidth = 0.42
        const gap = 0.03
        const step = plankWidth + gap
        const count = Math.floor(width / step)
        const plankLength = depth - 0.2

        for(let index = 0; index < count; index++)
        {
            const plank = new THREE.Mesh(
                new THREE.BoxGeometry(plankWidth, 0.12, plankLength),
                index % 5 === 0 ? this.materials.plankDark : this.materials.plank
            )

            plank.position.set(minX + plankWidth / 2 + index * step, this.deckHeight - 0.06, centerZ)
            this.group.add(plank)
        }

        // 甲板下的横向大梁
        const beamCount = Math.max(3, Math.round(width / 4))
        for(let index = 0; index < beamCount; index++)
        {
            const x = minX + 0.5 + (width - 1) * index / (beamCount - 1)
            const beam = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.24, depth + 0.2), this.materials.plankDark)
            beam.position.set(x, this.deckHeight - 0.24, centerZ)
            this.group.add(beam)
        }
    }

    // 上码头的斜坡（西端陆地入口）：从地面缓升到甲板面，车和人都能开/走上去
    buildRamp()
    {
        const { minX, minZ, maxZ } = this.deckRect
        const length = 4
        const width = (maxZ - minZ) - 2
        const angle = Math.atan2(this.deckHeight, length)

        this.ramp = { length, width, angle }

        const mesh = new THREE.Mesh(
            new THREE.BoxGeometry(Math.hypot(length, this.deckHeight) + 0.2, 0.16, width),
            this.materials.plank
        )
        mesh.position.set(minX - length / 2, this.deckHeight / 2, (minZ + maxZ) / 2)
        mesh.rotation.z = angle
        this.group.add(mesh)
    }

    // 支撑桩：沿甲板边缘打一圈，从甲板一直扎到水下
    buildPiles()
    {
        const { minX, maxX, minZ, maxZ } = this.deckRect
        const pileHeight = 5
        const xs = [ minX + 0.5, (minX + maxX) / 2, maxX - 0.5, maxX - 4 ]
        const zs = [ minZ + 0.5, maxZ - 0.5 ]

        for(const x of xs)
        {
            for(const z of zs)
            {
                const pile = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.2, pileHeight, 10), this.materials.pile)
                pile.position.set(x, this.deckHeight - 0.2 - pileHeight / 2, z)
                this.group.add(pile)
            }
        }
    }

    // 两条长边栏杆（东端朝海不设栏，方便停靠上船）
    buildRails()
    {
        const { minX, maxX, minZ, maxZ } = this.deckRect
        const length = (maxX - minX) - 1
        const count = Math.floor(length / 1.6)

        for(const z of [ minZ + 0.1, maxZ - 0.1 ])
        {
            for(let index = 0; index <= count; index++)
            {
                const post = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.9, 0.1), this.materials.plankDark)
                post.position.set(minX + 0.5 + index * 1.6, this.deckHeight + 0.45, z)
                this.group.add(post)
            }

            const rail = new THREE.Mesh(new THREE.BoxGeometry(length + 0.4, 0.09, 0.13), this.materials.plank)
            rail.position.set((minX + maxX) / 2, this.deckHeight + 0.85, z)
            this.group.add(rail)
        }
    }

    buildBollards()
    {
        const { minX, maxX, minZ, maxZ } = this.deckRect
        const points = [
            [ minX + 0.7, minZ + 0.7 ], [ minX + 0.7, maxZ - 0.7 ],
            [ maxX - 0.7, minZ + 0.7 ], [ maxX - 0.7, maxZ - 0.7 ],
            [ maxX - 4, minZ + 0.7 ], [ maxX - 4, maxZ - 0.7 ],
        ]

        for(const [ x, z ] of points)
        {
            const bollard = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.17, 0.5, 10), this.materials.metal)
            bollard.position.set(x, this.deckHeight + 0.25, z)
            this.group.add(bollard)
        }
    }

    buildLamps()
    {
        const { minX, maxX, minZ, maxZ } = this.deckRect
        const points = [
            [ minX + 1, minZ + 0.4 ], [ minX + 1, maxZ - 0.4 ],
            [ maxX - 2, minZ + 0.4 ], [ maxX - 2, maxZ - 0.4 ],
        ]

        for(const [ x, z ] of points)
        {
            const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.09, 3.1, 8), this.materials.metal)
            pole.position.set(x, this.deckHeight + 1.55, z)
            this.group.add(pole)

            const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.17, 12, 12), this.materials.lamp)
            bulb.position.set(x, this.deckHeight + 3.2, z)
            this.group.add(bulb)

            const light = new THREE.PointLight('#ffd9a0', 12, 14, 2)
            light.position.copy(bulb.position)
            this.group.add(light)
        }
    }

    // 货箱堆 + 集装箱，堆在西端（陆地入口一侧），别挡住尽头的船
    buildCargo()
    {
        const { minX, minZ, maxZ } = this.deckRect
        const baseX = minX + 2
        const baseZ = (minZ + maxZ) / 2 - 1.5

        const cratePositions = [
            [ baseX, baseZ, 0 ],
            [ baseX + 1.1, baseZ + 0.3, 0.3 ],
            [ baseX + 0.5, baseZ + 0.1, 0 ],
        ]

        for(let index = 0; index < cratePositions.length; index++)
        {
            const [ x, z, offset ] = cratePositions[index]
            const crate = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.85, 0.85), this.materials.plank)
            crate.position.set(x, this.deckHeight + 0.43 + (index === 2 ? 0.85 : 0), z)
            crate.rotation.y = offset
            this.group.add(crate)
        }
    }

    // 停靠在码头尽头（东端外侧深水）的一艘船：复用车模资源，纯装饰
    // 船旁的 BOARD 交互点：复用源码 InteractivePoints（靠近按交互键触发，样式与别的船一致）
    buildBoardPoint()
    {
        if(!this.game.interactivePoints)
            return

        const surface = this.game.water?.surfaceElevation || 0
        // 船在 group 局部 (16, _, -0.6)，世界坐标 = group 位置 + 局部
        const x = this.group.position.x + 16
        const z = this.group.position.z - 0.6

        this.boardPoint = this.game.interactivePoints.create(
            new THREE.Vector3(x, surface + 2.8, z),
            'To the Rhodes Island',
            InteractivePoints.ALIGN_LEFT,
            InteractivePoints.STATE_OPEN,
            () =>
            {
                // 上船：把玩家送到船甲板顶面（船体碰撞顶约 水面+1.5）
                const character = this.game.character
                if(character && character.body)
                    character.body.setTranslation({ x, y: surface + 2.6, z }, true)
            }
        )
    }

    buildBoat()
    {
        const resource = this.game.resources.boatModel

        if(!resource || !resource.scene)
            return

        const mesh = resource.scene.clone(true)

        // 上色 + 阴影 + 双面（同可驾驶船的 4 槽配色：船体红 / 压条深蓝 / 船尾紫灰 / 甲板奶白）
        const slots = [
            { name: 'boatHull', color: 0xe04a3c },
            { name: 'boatStripe', color: 0x324a6b },
            { name: 'boatStern', color: 0x5d5470 },
            { name: 'boatDeck', color: 0xfdf4e3 },
        ]
        let meshIndex = 0

        mesh.traverse((child) =>
        {
            if(!child.isMesh)
                return

            // 克隆材质，避免修改共享的原始船材质而影响其它可驾驶船
            if(Array.isArray(child.material))
                child.material = child.material.map((material) => material.clone())
            else if(child.material)
                child.material = child.material.clone()

            // 槽位按“第几个 mesh / Cube_N”认（glTF 把 4 个 primitive 拆成兄弟节点）
            const named = /^Cube_(\d+)$/.exec(child.name)
            const base = named ? Number(named[1]) : meshIndex
            meshIndex++

            const materials = Array.isArray(child.material) ? child.material : [ child.material ]

            for(let i = 0; i < materials.length; i++)
            {
                const material = materials[i]

                if(!material)
                    continue

                const slot = slots[(base + (named ? 0 : i)) % slots.length]
                material.name = slot.name

                if(material.color)
                    material.color.setHex(slot.color)

                material.side = THREE.DoubleSide
            }

            child.castShadow = true
            child.receiveShadow = true
        })

        // 这里不再单独 updateObject：外层 objects.add(group) 会统一转换一次材质。
        // 若这里也转，第二次会按“空名字”把已分好的 4 槽材质合并回同一种颜色。

        // 归一化到约 10m 长
        let box = new THREE.Box3().setFromObject(mesh)
        let size = box.getSize(new THREE.Vector3())
        const longest = Math.max(size.x, size.y, size.z) || 1
        mesh.scale.setScalar(10 / longest)

        // 转 90°：船身沿 z（南北向）贴着码头东端停靠
        mesh.rotation.y = - Math.PI / 2

        // 重新量包围盒：横向居中到停靠点，船底压到水面下一点
        box = new THREE.Box3().setFromObject(mesh)
        const center = box.getCenter(new THREE.Vector3())
        const waterY = this.game.water.surfaceElevation

        // 停靠点（局部）：码头东端外侧，世界约 (88, -62)
        mesh.position.x += 16 - center.x
        mesh.position.z += 0 - center.z
        mesh.position.y += (waterY - 0.4) - box.min.y

        this.group.add(mesh)
    }

    // 静态碰撞体：甲板可站立，集装箱 / 货箱 / 船可撞（fixed，位置固定）
    buildPhysics()
    {
        const ox = this.group.position.x
        const oz = this.group.position.z
        const dh = this.deckHeight
        const { minX, maxX, minZ, maxZ } = this.deckRect
        const baseX = minX + 2
        const baseZ = (minZ + maxZ) / 2 - 1.5

        const colliders = []

        // 甲板：一整块可站立平台
        colliders.push({
            shape: 'cuboid',
            parameters: [ (maxX - minX) / 2, 0.08, (maxZ - minZ) / 2 ],
            position: { x: ox + (minX + maxX) / 2, y: dh - 0.08, z: oz + (minZ + maxZ) / 2 },
        })

        // 上码头斜坡的碰撞面（绕 z 轴倾斜，接地面到甲板面）
        if(this.ramp)
        {
            const quaternion = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), this.ramp.angle)

            colliders.push({
                shape: 'cuboid',
                parameters: [ Math.hypot(this.ramp.length, dh) / 2, 0.08, this.ramp.width / 2 ],
                position: {
                    x: ox + minX - this.ramp.length / 2,
                    y: dh / 2,
                    z: oz + (minZ + maxZ) / 2,
                },
                quaternion: { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w },
            })
        }

        // 货箱（三个，第三个叠在上面）
        const crates = [
            [ baseX, dh + 0.43, baseZ ],
            [ baseX + 1.1, dh + 0.43, baseZ + 0.3 ],
            [ baseX + 0.5, dh + 0.43 + 0.85, baseZ + 0.1 ],
        ]
        for(const [ x, y, z ] of crates)
        {
            colliders.push({
                shape: 'cuboid',
                parameters: [ 0.425, 0.425, 0.425 ],
                position: { x: ox + x, y, z: oz + z },
            })
        }

        // 停在码头尽头的船（船身沿 z 长约 10m、宽约 4m）
        colliders.push({
            shape: 'cuboid',
            parameters: [ 2, 0.9, 5 ],
            position: {
                x: ox + 16,
                y: this.game.water.surfaceElevation + 0.6,
                z: oz - 0.6,
            },
        })

        this.game.objects.add(null, {
            type: 'fixed',
            friction: 0.4,
            restitution: 0,
            colliders,
        })
    }

    // NPC：Amiya —— 站立用 Posing 模型，移动用 Walk 模型，在甲板上来回巡视
    buildNpc()
    {
        const walkResource = this.game.resources.amiyaWalkModel
        const standResource = this.game.resources.amiyaStandModel

        if(!walkResource || !standResource)
            return

        const targetHeight = 1.68

        const prepare = (scene) =>
        {
            let box = new THREE.Box3().setFromObject(scene)
            const size = box.getSize(new THREE.Vector3())

            if(size.y > 0)
                scene.scale.setScalar(targetHeight / size.y)

            box = new THREE.Box3().setFromObject(scene)
            scene.position.y = - box.min.y

            // mixamo 模型默认朝 +z：转 -90° 让"前方"变成 +x（面朝海）
            scene.rotation.y = - Math.PI / 2

            return scene
        }

        this.walkModel = prepare(walkResource.scene)
        this.standModel = prepare(standResource.scene)

        this.walkModel.visible = false
        this.standModel.visible = true

        this.npc = new THREE.Group()
        this.npc.position.set(0.9, this.deckHeight, 0.2)
        this.npc.add(this.walkModel)
        this.npc.add(this.standModel)
        this.group.add(this.npc)

        // 动画：每个模型各一条 clip，并行播放，靠 visible 切换
        this.mixers = []

        const play = (scene, gltf) =>
        {
            const clips = gltf?.animations || []

            if(!clips.length)
                return null

            const mixer = new THREE.AnimationMixer(scene)
            mixer.clipAction(clips[0]).play()
            this.mixers.push(mixer)

            return mixer
        }

        play(this.walkModel, walkResource)
        play(this.standModel, standResource)

        this.label = this.createLabel('Amiya')
        this.label.position.set(0, targetHeight + 0.5, 0)
        this.npc.add(this.label)

        // 巡逻：在港口周边范围内随机游走，遇水自动绕开
        // 范围为世界坐标，这里换算成 group 局部坐标
        this.territory = { minX: 50, maxX: 90, minZ: - 90, maxZ: - 45 }
        this.waterElevation = this.game.water.surfaceElevation
        this.landMargin = 0.12
        this.walkSpeed = 1.45

        this.state = 'idle'
        this.timer = 1.6
        this.target = null

        // 碰撞体：圆柱套在阿米娅身上（kinematic 跟随，玩家/车撞得到但推不动 NPC）
        this.npcBody = this.game.objects.add(null, {
            type: 'kinematicPositionBased',
            position: {
                x: this.group.position.x + this.npc.position.x,
                y: this.npc.position.y,
                z: this.group.position.z + this.npc.position.z,
            },
            colliders: [
                { shape: 'cylinder', parameters: [ 0.84, 0.35 ], position: { x: 0, y: 0.84, z: 0 } },
            ],
        }).physical.body

        this.game.ticker.events.on('tick', () => this.updateNpc(), 12)
    }

    // 碰撞体跟随视觉位置（kinematic 体每帧用 setNextKinematicTranslation 推进）
    syncNpcBody()
    {
        if(!this.npcBody)
            return

        this.npcBody.setNextKinematicTranslation({
            x: this.group.position.x + this.npc.position.x,
            y: this.npc.position.y,
            z: this.group.position.z + this.npc.position.z,
        })
    }

    updateNpc()
    {
        const delta = this.game.ticker.delta

        this.syncNpcBody()

        for(const mixer of this.mixers)
            mixer.update(delta)

        // 玩家靠近（<6m）时：转向玩家、停下并打招呼；走远后恢复巡逻
        const player = this.game.player

        if(player && player.position)
        {
            const worldX = this.group.position.x + this.npc.position.x
            const worldZ = this.group.position.z + this.npc.position.z
            const dx = player.position.x - worldX
            const dz = player.position.z - worldZ
            const distance = Math.hypot(dx, dz)

            if(distance < 6)
            {
                // 面朝玩家（与行走同一朝向公式：模型内部已转 -90°，面朝 +x）
                this.npc.rotation.y = Math.atan2(- dz, dx)
                this.walkModel.visible = false
                this.standModel.visible = true
                this.state = 'idle'
                this.timer = 1.2

                if(!this.isGreeting)
                {
                    this.isGreeting = true
                    this.setLabel('博士，你来了')
                }

                return
            }

            if(this.isGreeting && distance > 7.5)
            {
                this.isGreeting = false
                this.setLabel('Amiya')
                this.timer = 0.6
            }
        }

        if(this.state === 'idle')
        {
            this.timer -= delta

            if(this.timer > 0)
                return

            const target = this.pickRandomTarget()

            if(!target)
            {
                // 附近全是水，原地再站一会
                this.timer = 1.6
                return
            }

            this.target = target
            this.state = 'walking'
            this.walkModel.visible = true
            this.standModel.visible = false

            return
        }

        // walking：朝随机目标点走，到达就换站立
        const dx = this.target.x - this.npc.position.x
        const dz = this.target.z - this.npc.position.z
        const distance = Math.hypot(dx, dz)

        if(distance < 0.18)
        {
            this.state = 'idle'
            this.timer = 2.5 + Math.random() * 3.5
            this.walkModel.visible = false
            this.standModel.visible = true
            this.snapToGround()

            return
        }

        const step = Math.min(this.walkSpeed * delta, distance)
        this.npc.position.x += (dx / distance) * step
        this.npc.position.z += (dz / distance) * step
        // 模型内部已转 -90°，面朝 +x，所以用 atan2(-dz, dx) 朝向移动方向
        this.npc.rotation.y = Math.atan2(- dz, dx)
        this.snapToGround()
    }

    // 在范围内、当前站位附近随机挑一个陆地目标点（避开水面）
    pickRandomTarget()
    {
        const offsetX = this.group.position.x
        const offsetZ = this.group.position.z

        const minLocalX = this.territory.minX - offsetX
        const maxLocalX = this.territory.maxX - offsetX
        const minLocalZ = this.territory.minZ - offsetZ
        const maxLocalZ = this.territory.maxZ - offsetZ

        const fromX = this.npc.position.x
        const fromZ = this.npc.position.z

        for(let attempt = 0; attempt < 32; attempt++)
        {
            const angle = Math.random() * Math.PI * 2
            const radius = 4 + Math.random() * 10

            let x = fromX + Math.cos(angle) * radius
            let z = fromZ + Math.sin(angle) * radius

            // 限制在矩形范围内
            x = Math.max(minLocalX, Math.min(maxLocalX, x))
            z = Math.max(minLocalZ, Math.min(maxLocalZ, z))

            // 太近就换一个方向
            if((x - fromX) ** 2 + (z - fromZ) ** 2 < 2.25)
                continue

            const groundY = this.sampleGroundY(offsetX + x, offsetZ + z)

            // 打不到地面或落在水里 → 换点
            if(groundY === null || groundY < this.waterElevation + this.landMargin)
                continue

            return { x, z }
        }

        return null
    }

    // 把 npc 贴到当前所在位置的地面高度（甲板范围内则站在甲板面上）
    snapToGround()
    {
        const localX = this.npc.position.x
        const localZ = this.npc.position.z

        if(
            localX > this.deckRect.minX && localX < this.deckRect.maxX &&
            localZ > this.deckRect.minZ && localZ < this.deckRect.maxZ
        )
        {
            this.npc.position.y = this.deckHeight
            return
        }

        const groundY = this.sampleGroundY(this.group.position.x + localX, this.group.position.z + localZ)

        if(groundY !== null)
            this.npc.position.y = groundY
    }

    // 地面高度：直接读地形顶点算出的高度（Boats 里的纯 CPU 双线性采样），
    // 不依赖物理射线，因此不会被车辆、树木等物体挡住而"站到车顶/树顶"
    sampleGroundY(worldX, worldZ)
    {
        const boats = this.game.world && this.game.world.boats

        if(boats && typeof boats.bedHeightAt === 'function')
            return boats.bedHeightAt(worldX, worldZ)

        return null
    }

    // 更新头顶名牌文字（重绘 canvas 贴图；同文字不重复重建）
    setLabel(text)
    {
        if(!this.label || this.labelText === text)
            return

        this.labelText = text

        const y = this.label.position.y
        this.npc.remove(this.label)
        this.label.material.map?.dispose()
        this.label.material.dispose()
        this.label = this.createLabel(text)
        this.label.position.set(0, y, 0)
        this.npc.add(this.label)
    }

    createLabel(text)
    {
        const canvas = document.createElement('canvas')
        canvas.width = 512
        canvas.height = 128

        const context = canvas.getContext('2d')

        context.fillStyle = 'rgba(12, 16, 22, 0.62)'
        context.beginPath()
        context.roundRect(56, 24, 400, 80, 22)
        context.fill()

        context.font = 'bold 58px "Microsoft YaHei", "Segoe UI", sans-serif'
        context.textAlign = 'center'
        context.textBaseline = 'middle'
        context.fillStyle = '#ffffff'
        context.fillText(text, 256, 66)

        const texture = new THREE.CanvasTexture(canvas)
        texture.colorSpace = THREE.SRGBColorSpace

        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            depthWrite: false,
        }))

        sprite.scale.set(2.6, 0.65, 1)

        return sprite
    }
}
