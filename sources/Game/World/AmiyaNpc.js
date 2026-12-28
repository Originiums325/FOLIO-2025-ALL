import * as THREE from 'three/webgpu'
import { Game } from '../Game.js'

/**
 * 独立 NPC 组件：Amiya（只有 NPC，没有任何码头 / 木板 / 船 / 灯 / 交互点）
 * - 双模型（Walk / Standing Posing）+ AnimationMixer，按 visible 切换，头顶一块 canvas 名牌
 * - 站在子萁领地（世界坐标 x 50~90 / z -90~-45）的陆地上，随机巡逻并避开水面
 * - 每帧用 Boats.bedHeightAt 采地形高度贴地（没有甲板，直接贴地面）
 * - 玩家靠近 6m 内转向玩家并打招呼，走远 7.5m 之外恢复巡逻
 * - 只有一个 kinematic 圆柱碰撞体跟随，玩家 / 车撞得到但推不动
 */
export class AmiyaNpc
{
    constructor()
    {
        this.game = Game.getInstance()

        const walkResource = this.game.resources.amiyaWalkModel
        const standResource = this.game.resources.amiyaStandModel

        if(!walkResource || !standResource)
            return

        // 模型归一化目标身高
        this.targetHeight = 1.68

        // 行走速度与暂停时长：与 AmiyaHarbor 里的 NPC 保持一致
        this.walkSpeed = 1.45

        // 水面高度与出水余量：地形低于「水面 + 余量」即视为水，不往那儿站
        this.waterElevation = this.game.water.surfaceElevation
        this.landMargin = 0.12

        // 巡逻范围（世界坐标）：子萁领地
        this.territory = { minX: 50, maxX: 90, minZ: -90, maxZ: -45 }

        // 略放大一圈的罗德岛办事处占地（实际约 x 49~67 / z -56~-44），出生点与巡逻点都绕开
        this.officeRect = { minX: 47, maxX: 69, minZ: -58, maxZ: -42 }

        // 起点偏好：领地东南侧靠海的陆地
        this.preferredSpawn = { x: 78, z: -52 }

        // 巡逻状态机
        this.state = 'idle'
        this.timer = 1.6
        this.target = null
        this.isGreeting = false

        // NPC 容器：位置直接用世界坐标
        this.group = new THREE.Group()

        // 模型归一化（身高 / 朝向 / 脚底对齐），材质直接用共享资源
        this.walkModel = this.prepare(walkResource.scene)
        this.standModel = this.prepare(standResource.scene)

        this.walkModel.visible = false
        this.standModel.visible = true

        this.group.add(this.walkModel)
        this.group.add(this.standModel)

        // 动画：两个模型各一条 clip，同时播放，靠 visible 切换
        this.mixers = []
        this.play(this.walkModel, walkResource)
        this.play(this.standModel, standResource)

        // 头顶名牌
        this.label = this.createLabel('Amiya')
        this.label.position.set(0, this.targetHeight + 0.5, 0)
        this.group.add(this.label)

        // 站位：挑一个领地内的陆地，并采样地形高度贴地
        const spawn = this.findSpawn()
        const groundY = this.sampleGroundY(spawn.x, spawn.z)

        this.group.position.set(
            spawn.x,
            groundY === null ? this.waterElevation : groundY,
            spawn.z
        )

        // 交给对象系统：统一开阴影，并把材质转换一次
        // （只转这一次；再单独 updateObject 会按重复的材质名把颜色并成同一种）
        this.game.objects.add({ model: this.group })

        // 碰撞体：圆柱套在阿米娅身上（kinematic 跟随，玩家 / 车撞得到但推不动）
        this.npcBody = this.game.objects.add(null, {
            type: 'kinematicPositionBased',
            position: {
                x: this.group.position.x,
                y: this.group.position.y,
                z: this.group.position.z,
            },
            colliders: [
                { shape: 'cylinder', parameters: [ 0.84, 0.35 ], position: { x: 0, y: 0.84, z: 0 } },
            ],
        }).physical.body

        this.game.ticker.events.on('tick', () => this.updateNpc(), 12)
    }

    // 模型归一化：缩到 1.68m 高、脚底落在容器原点、转向与 AmiyaHarbor 里的 NPC 一致
    prepare(scene)
    {
        let box = new THREE.Box3().setFromObject(scene)
        const size = box.getSize(new THREE.Vector3())

        if(size.y > 0)
            scene.scale.setScalar(this.targetHeight / size.y)

        box = new THREE.Box3().setFromObject(scene)
        scene.position.y = - box.min.y

        // mixamo 模型默认朝 +z：转 -90° 让"前方"变成 +x（与行走朝向公式配套）
        scene.rotation.y = - Math.PI / 2

        return scene
    }

    // 每条 clip 各建一个 mixer 并立刻播放（切换只改 visible，动作接得上）
    play(scene, gltf)
    {
        const clips = gltf?.animations || []

        if(!clips.length)
            return null

        const mixer = new THREE.AnimationMixer(scene)
        mixer.clipAction(clips[0]).play()
        this.mixers.push(mixer)

        return mixer
    }

    // 起点：优先偏好点，其次几个候选点，都不行就在领地内按 2m 网格扫描挑最近的陆地
    findSpawn()
    {
        const candidates = [
            this.preferredSpawn,
            { x: 76, z: - 60 },
            { x: 72, z: - 48 },
            { x: 70, z: - 74 },
            { x: 60, z: - 82 },
            { x: 52, z: - 70 },
        ]

        for(const candidate of candidates)
        {
            if(this.isWalkable(candidate.x, candidate.z))
                return candidate
        }

        let best = null
        let bestDistance = Infinity

        for(let x = this.territory.minX + 1; x <= this.territory.maxX - 1; x += 2)
        {
            for(let z = this.territory.minZ + 1; z <= this.territory.maxZ - 1; z += 2)
            {
                if(!this.isWalkable(x, z))
                    continue

                const distance = (x - this.preferredSpawn.x) ** 2 + (z - this.preferredSpawn.z) ** 2

                if(distance < bestDistance)
                {
                    bestDistance = distance
                    best = { x, z }
                }
            }
        }

        // 整片领地都是水：退回偏好点，至少保证 NPC 还在场上
        return best || this.preferredSpawn
    }

    // 这个点能不能站人：在领地内、不在办事处占地上、且地形高于水面
    isWalkable(x, z)
    {
        if(x < this.territory.minX || x > this.territory.maxX || z < this.territory.minZ || z > this.territory.maxZ)
            return false

        if(
            x > this.officeRect.minX && x < this.officeRect.maxX &&
            z > this.officeRect.minZ && z < this.officeRect.maxZ
        )
            return false

        const groundY = this.sampleGroundY(x, z)

        return groundY !== null && groundY >= this.waterElevation + this.landMargin
    }

    // 碰撞体跟随视觉位置（kinematic 体每帧用 setNextKinematicTranslation 推进）
    syncNpcBody()
    {
        if(!this.npcBody)
            return

        this.npcBody.setNextKinematicTranslation({
            x: this.group.position.x,
            y: this.group.position.y,
            z: this.group.position.z,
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
            const dx = player.position.x - this.group.position.x
            const dz = player.position.z - this.group.position.z
            const distance = Math.hypot(dx, dz)

            if(distance < 6)
            {
                // 面朝玩家（与行走同一朝向公式：模型内部已转 -90°，面朝 +x）
                this.group.rotation.y = Math.atan2(- dz, dx)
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
        const dx = this.target.x - this.group.position.x
        const dz = this.target.z - this.group.position.z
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
        this.group.position.x += (dx / distance) * step
        this.group.position.z += (dz / distance) * step
        // 模型内部已转 -90°，面朝 +x，所以用 atan2(-dz, dx) 朝向移动方向
        this.group.rotation.y = Math.atan2(- dz, dx)
        this.snapToGround()
    }

    // 在领地范围内、当前站位附近随机挑一个陆地目标点（避开水面）
    pickRandomTarget()
    {
        const fromX = this.group.position.x
        const fromZ = this.group.position.z

        for(let attempt = 0; attempt < 32; attempt++)
        {
            const angle = Math.random() * Math.PI * 2
            const radius = 4 + Math.random() * 10

            const x = Math.max(this.territory.minX, Math.min(this.territory.maxX, fromX + Math.cos(angle) * radius))
            const z = Math.max(this.territory.minZ, Math.min(this.territory.maxZ, fromZ + Math.sin(angle) * radius))

            // 太近就换一个方向
            if((x - fromX) ** 2 + (z - fromZ) ** 2 < 2.25)
                continue

            // 打不到地面、落在水里或压到办事处 → 换点
            if(!this.isWalkable(x, z))
                continue

            return { x, z }
        }

        return null
    }

    // 贴地：没有甲板了，直接把容器贴到当前所在位置的地形高度
    snapToGround()
    {
        const groundY = this.sampleGroundY(this.group.position.x, this.group.position.z)

        if(groundY !== null)
            this.group.position.y = groundY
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
        this.group.remove(this.label)
        this.label.material.map?.dispose()
        this.label.material.dispose()
        this.label = this.createLabel(text)
        this.label.position.set(0, y, 0)
        this.group.add(this.label)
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
