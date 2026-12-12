import { Bot, Context, HTTP, omit, Schema, segment, Universal } from '@satorijs/core'
import { HttpAdapter } from './http'
import { MatrixMessageEncoder } from './message'
import * as Matrix from './types'
import { adaptMessage, decodeUser, dispatchSession, getMemberDisplayNames } from './utils'
import { VirtualAuthor, virtualUser, VirtualUsers } from './virtual-user'

export class MatrixBot<C extends Context = Context> extends Bot<C, MatrixBot.Config> {
  static MessageEncoder = MatrixMessageEncoder
  static inject = ['http']

  http: HTTP
  id: string
  endpoint: string
  rooms: string[] = []
  internal: Matrix.Internal

  private disposePresence?: () => void
  private memberDisplayNames = new Map<string, Map<string, string>>()
  private virtualUsers = new VirtualUsers(this)

  constructor(ctx: C, config: MatrixBot.Config) {
    super(ctx, config, 'matrix')
    this.id = config.id
    this.user = {
      id: `@${this.id}:${config.host}`,
      name: config.name || this.id,
    }
    this.endpoint = (config.endpoint || `https://${config.host}`) + '/_matrix'
    this.internal = new Matrix.Internal(this)
    ctx.plugin(HttpAdapter, this)
  }

  startPresenceUpdates() {
    if (!this.config.keepOnline) return
    this.disposePresence?.()
    this.disposePresence = this.ctx.effect(() => {
      let stopped = false
      let timer: ReturnType<typeof setTimeout>
      let request: AbortController | undefined
      const refresh = async () => {
        request = new AbortController()
        try {
          await this.internal.setOnline(request.signal)
        } catch (error) {
          if (!stopped) this.logger.debug('failed to refresh presence', error)
        } finally {
          request = undefined
          if (!stopped) timer = setTimeout(refresh, 20_000)
        }
      }
      refresh()
      return () => {
        stopped = true
        clearTimeout(timer)
        request?.abort()
      }
    }, 'matrix.presence')
  }

  stopPresenceUpdates() {
    this.disposePresence?.()
    this.disposePresence = undefined
  }

  async initialize() {
    let user: Matrix.User
    try {
      user = await this.internal.register(this.id, this.config.asToken)
    } catch (error) {
      if (!this.ctx.http.isError(error) || !error.response) throw error
      const { status, data } = error.response
      const errcode = data?.errcode
      if (status !== 400 || errcode !== 'M_USER_IN_USE') {
        const code = typeof errcode === 'string' && /^M_[A-Z0-9_]+$/.test(errcode) ? ` ${errcode}` : ''
        throw new Error(`Matrix registration failed (HTTP ${status}${code})`, { cause: error })
      }
    }
    if (!user) user = await this.internal.login(this.id, this.config.asToken)
    this.http = this.ctx.http.extend({
      ...this.config,
      endpoint: this.endpoint,
      headers: {
        'Authorization': `Bearer ${user.access_token}`,
      },
    })
    if (this.config.name) {
      await this.internal.setDisplayName(this.userId, this.config.name)
    }
    if (this.config.avatar) {
      const { data, type } = await this.http.file(this.config.avatar)
      await this.internal.setAvatar(this.userId, Buffer.from(data), type)
    }
    await this.getLogin()
    const sync = await this.syncRooms()
    // dispatch invitations
    if (!sync?.rooms?.invite) return
    setTimeout(() => Object.entries(sync.rooms.invite).forEach(([roomId, room]) => {
      const event = room.invite_state?.events?.find(event =>
        event.type === 'm.room.member' && event.state_key === this.userId
        && (event.content as Matrix.M_ROOM_MEMBER).membership === 'invite')
      if (event) dispatchSession(this, { ...event, room_id: roomId })
    }))
  }

  async getMessage(channelId: string, messageId: string) {
    const event = await this.internal.getEvent(channelId, messageId)
    return await adaptMessage(this, event)
  }

  isVirtualUser(userId: string) {
    return this.virtualUsers.owns(userId)
  }

  async sendAs(channelId: string, content: segment.Fragment, author: VirtualAuthor): Promise<string[] | undefined> {
    let internal: Matrix.Internal | undefined
    try {
      internal = await this.virtualUsers.prepare(channelId, author)
    } catch {
      this.logger.warn('Could not prepare a Matrix virtual user in room %s', channelId)
    }
    if (!internal) return
    const options: NonNullable<Parameters<MatrixBot['sendMessage']>[3]> & { [virtualUser]: Matrix.Internal } = { [virtualUser]: internal }
    try {
      return await this.sendMessage(channelId, content, undefined, options)
    } catch (error) {
      this.virtualUsers.forgetRoom(internal, channelId)
      throw error
    }
  }

  async deleteMessage(channelId: string, messageId: string) {
    await this.internal.redactEvent(channelId, messageId)
  }

  async getLogin() {
    this.user = await this.getUser(this.userId)
    return this.toJSON()
  }

  async getUser(userId: string) {
    const profile = await this.internal.getProfile(userId)
    const user = decodeUser(profile, userId)
    user.avatar = user.avatar && this.internal.getAssetUrl(user.avatar)
    return user
  }

  async getGuild(guildId: string) {
    const { id, name } = await this.getChannel(guildId)
    return { id, name }
  }

  async getChannel(id: string) {
    const events = await this.internal.getState(id)
    const name = (events.find(event => event.type === 'm.room.name')?.content as Matrix.M_ROOM_NAME)?.name
    return { id, name, type: Universal.Channel.Type.TEXT }
  }

  async getGuildList() {
    const data = await Promise.all(this.rooms.map(roomId => this.getGuild(roomId)))
    return { data }
  }

  async getChannelList(guildId: string) {
    const data = await Promise.all(this.rooms.map(roomId => this.getChannel(roomId)))
    return { data }
  }

  async getGuildMemberList(guildId: string) {
    const state = await this.internal.getState(guildId)
    const levels = state.find(event => event.type === 'm.room.power_levels').content as Matrix.M_ROOM_POWER_LEVELS
    const data = state
      .filter(event => event.type === 'm.room.member')
      .map(event => {
        const content = event.content as Matrix.M_ROOM_MEMBER
        return {
          user: decodeUser(content, event.state_key),
          isBot: !!this.ctx.bots.find(bot => bot.userId === event.state_key),
          roles: [{ id: levels.users[event.state_key].toString() }],
        }
      })
    return { data }
  }

  async getGuildMember(guildId: string, userId: string) {
    const { data } = await this.getGuildMemberList(guildId)
    return data.find(member => member.user.id === userId)
  }

  async createReaction(channelId: string, messageId: string, emojiId: string) {
    await this.internal.sendReaction(channelId, messageId, emojiId)
  }

  async handleFriendRequest() { }

  // as utils.ts commented, messageId is roomId
  async handleGuildRequest(messageId: string, approve: boolean, commit: string) {
    if (approve) {
      await this.internal.joinRoom(messageId, commit)
    } else {
      await this.internal.leaveRoom(messageId, commit)
    }
    this.syncRooms()
  }

  // will be called after m.room.member received
  async syncRooms() {
    const sync = await this.internal.sync(true)
    if (!sync) return
    const joined = Object.entries(sync.rooms?.join ?? {})
    this.rooms = joined.map(([id]) => id)
    this.memberDisplayNames = new Map(joined.map(([id, room]) => [id, getMemberDisplayNames(room)]))
    return sync
  }

  getMemberDisplayName(roomId: string, userId: string) {
    return this.memberDisplayNames.get(roomId)?.get(userId) ?? userId
  }
}

export namespace MatrixBot {
  export interface Config extends HTTP.Config {
    name?: string
    avatar?: string
    id?: string
    hsToken?: string
    asToken?: string
    host?: string
    path?: string
    keepOnline?: boolean
    virtualUserPrefix?: string
  }

  export const Config: Schema<Config> = Schema.object({
    name: Schema.string().description('机器人的名称，如果设置了将会在启动时为机器人更改。'),
    avatar: Schema.string().description('机器人的头像地址，如果设置了将会在启动时为机器人更改。'),
    id: Schema.string().description('机器人的 ID。机器人最后的用户名将会是 `@{id}:{host}`。').required(),
    host: Schema.string().description('Matrix Homeserver 域名。').required(),
    hsToken: Schema.string().description('hs_token').role('secret').required(),
    asToken: Schema.string().description('as_token').role('secret').required(),
    endpoint: Schema.string().description('Matrix Homeserver 地址。默认为 `https://{host}`。'),
    path: Schema.string().description('Matrix Application Service 的路径。默认为 `/matrix`。').default('/matrix'),
    keepOnline: Schema.boolean().description('连接期间定期刷新机器人在 Matrix 上的在线状态。').default(false),
    virtualUserPrefix: Schema.string().description('应用服务为虚拟用户预留的本地用户名开头。'),
    ...omit(HTTP.Config.dict, ['endpoint']),
  })
}
