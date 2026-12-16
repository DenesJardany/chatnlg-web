import { createSeedData } from './seedData.js';

const STORAGE_KEY = 'chatnlg_db_v1';
const EMAIL_REGEX = /^[a-z0-9._-]+@nlgbp\.hu$/i;

function makeId(prefix) {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${rand}`;
}

export class LocalBackend {
  constructor(onSync) {
    this.onSync = onSync;
    this.channel = typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel('chatnlg_sync')
      : null;

    if (this.channel) {
      this.channel.onmessage = () => {
        this.load();
        if (this.onSync) this.onSync();
      };
    }
    this.load();
  }

  close() {
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  load() {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      this.data = createSeedData();
      this.save(false);
    } else {
      try {
        this.data = JSON.parse(raw);
      } catch {
        this.data = createSeedData();
        this.save(false);
      }
    }
  }

  save(broadcast = true) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.data));
    if (broadcast && this.channel) {
      this.channel.postMessage({ type: 'sync', at: Date.now() });
    }
  }

  getStateForUser(userId) {
    const user = this.data.users.find((u) => u.id === userId) || null;
    const teams = this.data.teams.filter((t) => {
      if (!user) return false;
      if (user.role === 'teacher') {
        return t.teacherId === user.id || t.memberIds.includes(user.id);
      }
      return t.memberIds.includes(user.id);
    });
    const teamIds = new Set(teams.map((t) => t.id));
    const posts = this.data.posts
      .filter((p) => teamIds.has(p.teamId))
      .sort((a, b) => b.createdAt - a.createdAt);
    const sheets = this.data.sheets.filter((s) => {
      if (!user) return false;
      if (s.authorId === user.id) return true;
      if (s.teamId && teamIds.has(s.teamId) && s.published) return true;
      return false;
    });
    const chats = this.data.chats.filter((c) => user && c.participantIds.includes(user.id));

    return {
      school: this.data.school,
      currentUser: user,
      users: this.data.users,
      teams,
      allTeams: this.data.teams,
      posts,
      sheets,
      chats
    };
  }

  #deriveNameFromEmail(email) {
    const local = email.split('@')[0].replace(/\d+$/, '');
    return local
      .split('.')
      .filter(Boolean)
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(' ');
  }

  async request(url, options = {}) {
    this.load();
    const parsed = new URL(url, 'http://local');
    const pathname = parsed.pathname;
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : {};

    if (method === 'GET' && pathname === '/api/bootstrap') {
      const userId = parsed.searchParams.get('userId') || 'u-njanos';
      return this.getStateForUser(userId);
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const normalized = String(body.email || '').trim().toLowerCase();
      if (!EMAIL_REGEX.test(normalized)) {
        throw new Error('School email must end with @nlgbp.hu (e.g. n.janos24@nlgbp.hu)');
      }
      let user = this.data.users.find((u) => u.email.toLowerCase() === normalized);
      if (!user) {
        const displayName = String(body.name || '').trim() || this.#deriveNameFromEmail(normalized);
        const localPart = normalized.split('@')[0];
        const detectedYear = localPart.match(/(\d{2})$/)?.[1];
        const finalRole = body.role === 'teacher' || (!body.role && !detectedYear) ? 'teacher' : 'student';
        const finalClass = String(body.classGroup || (finalRole === 'student' ? '11.B' : 'Staff')).trim();
        const parts = displayName.split(/\s+/).filter(Boolean);
        const initials = parts.length >= 2
          ? (parts[0][0] + parts[1][0]).toUpperCase()
          : displayName.slice(0, 2).toUpperCase();
        const palette = ['#7c3aed', '#2563eb', '#059669', '#d97706', '#e11d48', '#0891b2'];
        user = {
          id: makeId('u'),
          name: displayName,
          email: normalized,
          role: finalRole,
          classGroup: finalClass,
          entryYear: detectedYear ? Number(detectedYear) : undefined,
          initials,
          color: palette[this.data.users.length % palette.length],
          status: 'online',
          bio: finalRole === 'teacher' ? 'Tanár · Nagy László Gimnázium' : `${finalClass} tanuló · Nagy László Gimnázium`
        };
        this.data.users.push(user);
        for (const team of this.data.teams) {
          if (finalRole === 'student' && team.classGroup === finalClass && !team.memberIds.includes(user.id)) {
            team.memberIds.push(user.id);
          }
        }
        this.save();
      }
      return { user, state: this.getStateForUser(user.id) };
    }

    if (method === 'POST' && pathname === '/api/teams') {
      const creator = this.data.users.find((u) => u.id === body.creatorId);
      if (!creator) throw new Error('User not found');
      const cleanName = String(body.name || '').trim();
      if (!cleanName) throw new Error('Team name is required');
      const team = {
        id: makeId('t'),
        name: cleanName,
        subject: String(body.subject || 'Általános').trim(),
        classGroup: String(body.classGroup || '11.B').trim(),
        badge: String(body.badge || cleanName.slice(0, 2)).trim().toUpperCase().slice(0, 4),
        badgeBg: body.badgeBg || '#5b5fc7',
        teacherId: creator.role === 'teacher' ? creator.id : 'u-palfi',
        memberIds: [creator.id],
        hiddenBy: [],
        description: String(body.description || '').trim()
      };
      if (creator.role === 'teacher') {
        for (const u of this.data.users) {
          if (u.role === 'student' && u.classGroup === team.classGroup && !team.memberIds.includes(u.id)) {
            team.memberIds.push(u.id);
          }
        }
      }
      this.data.teams.push(team);
      this.save();
      return { team };
    }

    if (method === 'POST' && pathname === '/api/teams/join') {
      const team = this.data.teams.find((t) => t.id === body.teamId);
      if (!team) throw new Error('Team not found');
      if (!team.memberIds.includes(body.userId)) {
        team.memberIds.push(body.userId);
        this.save();
      }
      return { team };
    }

    if (method === 'POST' && pathname === '/api/teams/hide') {
      const team = this.data.teams.find((t) => t.id === body.teamId);
      if (!team) throw new Error('Team not found');
      if (!Array.isArray(team.hiddenBy)) team.hiddenBy = [];
      const idx = team.hiddenBy.indexOf(body.userId);
      if (idx === -1) team.hiddenBy.push(body.userId);
      else team.hiddenBy.splice(idx, 1);
      this.save();
      return { team };
    }

    if (method === 'POST' && pathname === '/api/posts') {
      const post = {
        id: makeId('post'),
        teamId: body.teamId,
        authorId: body.authorId,
        title: String(body.title || '').trim(),
        body: String(body.body || '').trim(),
        sheetId: body.sheetId || null,
        createdAt: Date.now(),
        reactions: {},
        replies: []
      };
      if (!post.title && !post.body && !post.sheetId) throw new Error('Post content is required');
      this.data.posts.unshift(post);
      this.save();
      return { post };
    }

    if (method === 'POST' && pathname === '/api/posts/reply') {
      const post = this.data.posts.find((p) => p.id === body.postId);
      if (!post) throw new Error('Post not found');
      const cleanBody = String(body.body || '').trim();
      if (!cleanBody) throw new Error('Reply cannot be empty');
      const reply = { id: makeId('rep'), authorId: body.authorId, body: cleanBody, createdAt: Date.now() };
      post.replies.push(reply);
      this.save();
      return { post, reply };
    }

    if (method === 'POST' && pathname === '/api/posts/react') {
      const post = this.data.posts.find((p) => p.id === body.postId);
      if (!post) throw new Error('Post not found');
      if (!post.reactions) post.reactions = {};
      if (!post.reactions[body.emoji]) post.reactions[body.emoji] = [];
      const list = post.reactions[body.emoji];
      const idx = list.indexOf(body.userId);
      if (idx === -1) list.push(body.userId);
      else list.splice(idx, 1);
      if (list.length === 0) delete post.reactions[body.emoji];
      this.save();
      return { post };
    }

    if (method === 'POST' && pathname === '/api/chats/open') {
      let target = body.targetUserId
        ? this.data.users.find((u) => u.id === body.targetUserId)
        : null;
      if (!target && body.targetEmail) {
        const normalized = String(body.targetEmail).trim().toLowerCase();
        target = this.data.users.find((u) => u.email.toLowerCase() === normalized);
        if (!target) {
          if (!EMAIL_REGEX.test(normalized)) throw new Error('Please enter a valid @nlgbp.hu school email');
          const res = await this.request('/api/auth/login', {
            method: 'POST',
            body: JSON.stringify({ email: normalized })
          });
          target = res.user;
        }
      }
      if (!target) throw new Error('Recipient not found');
      let chat = this.data.chats.find(
        (c) => c.participantIds.length === 2 && c.participantIds.includes(body.userId) && c.participantIds.includes(target.id)
      );
      if (!chat) {
        chat = { id: makeId('c'), participantIds: [body.userId, target.id], title: null, messages: [] };
        this.data.chats.push(chat);
        this.save();
      }
      return { chat, target };
    }

    if (method === 'POST' && pathname === '/api/chats/message') {
      const chat = this.data.chats.find((c) => c.id === body.chatId);
      if (!chat) throw new Error('Chat not found');
      const cleanText = String(body.text || '').trim();
      if (!cleanText && !body.sheetId) throw new Error('Message cannot be empty');
      const message = {
        id: makeId('m'),
        senderId: body.senderId,
        text: cleanText,
        sheetId: body.sheetId || null,
        createdAt: Date.now()
      };
      chat.messages.push(message);
      this.save();
      return { chat, message };
    }

    if (method === 'POST' && pathname === '/api/sheets') {
      const now = Date.now();
      if (body.id) {
        const existing = this.data.sheets.find((s) => s.id === body.id);
        if (existing) {
          if (existing.authorId !== body.authorId) {
            throw new Error('Only the author can modify the original sheet. Make a personal copy instead.');
          }
          existing.title = String(body.title || existing.title).trim();
          existing.kind = body.kind || existing.kind;
          existing.teamId = body.teamId !== undefined ? body.teamId : existing.teamId;
          existing.published = body.published !== undefined ? Boolean(body.published) : existing.published;
          existing.pages = Array.isArray(body.pages) ? body.pages : existing.pages;
          existing.updatedAt = now;
          this.save();
          return { sheet: existing };
        }
      }
      const sheet = {
        id: makeId('s'),
        title: String(body.title || 'Untitled Sheet').trim(),
        kind: body.kind || body.pages?.[0]?.type || 'whiteboard',
        teamId: body.teamId || null,
        authorId: body.authorId,
        published: Boolean(body.published),
        createdAt: now,
        updatedAt: now,
        pages: Array.isArray(body.pages) && body.pages.length ? body.pages : []
      };
      this.data.sheets.unshift(sheet);
      this.save();
      return { sheet };
    }

    if (method === 'POST' && pathname === '/api/sheets/publish') {
      const sheet = this.data.sheets.find((s) => s.id === body.sheetId);
      if (!sheet) throw new Error('Sheet not found');
      const author = this.data.users.find((u) => u.id === body.authorId);
      if (!author || author.role !== 'teacher') throw new Error('Only teachers can publish sheets to a team');
      sheet.teamId = body.teamId;
      sheet.published = true;
      sheet.updatedAt = Date.now();
      const post = {
        id: makeId('post'),
        teamId: body.teamId,
        authorId: body.authorId,
        title: body.postTitle || `Új tanári lap: ${sheet.title}`,
        body: body.postBody || `Megosztottam a(z) "${sheet.title}" című anyagot.`,
        sheetId: sheet.id,
        createdAt: Date.now(),
        reactions: {},
        replies: []
      };
      this.data.posts.unshift(post);
      this.save();
      return { sheet, post };
    }

    if (method === 'POST' && pathname === '/api/sheets/clone') {
      const src = this.data.sheets.find((s) => s.id === body.sheetId);
      if (!src) throw new Error('Sheet not found');
      const now = Date.now();
      const copy = {
        ...JSON.parse(JSON.stringify(src)),
        id: makeId('s'),
        title: `${src.title} (Saját másolat)`,
        authorId: body.userId,
        teamId: null,
        published: false,
        createdAt: now,
        updatedAt: now
      };
      this.data.sheets.unshift(copy);
      this.save();
      return { sheet: copy };
    }

    throw new Error(`Unsupported route: ${method} ${pathname}`);
  }
}
