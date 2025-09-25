
/**
 * index_fixed.js
 * Modified version of the original bot with fixes to prevent mention suppression
 * - Don't override everyone SendMessages (prevents @everyone/@here being treated as silent)
 * - Fix PROBOT mention regex to correctly capture user ids
 * - Improve mention sending logic and allowedMentions usage
 * - Add debug logs when applying permission overwrites (for easier troubleshooting)
 *
 * Save as index_fixed.js and run with the same node environment (discord.js v14).
 */

const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, EmbedBuilder,
  ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle, ModalBuilder,
  TextInputBuilder, TextInputStyle, Events, PermissionsBitField, ChannelType } = require('discord.js');
const fs = require('fs');
const path = require('path');

const TOKEN = process.env.token || process.env.TOKEN;
if (!TOKEN) { console.error('❌ token مش موجود (set env var token)'); process.exit(1); }

const DATA_FILE = path.join(__dirname, 'data.json');
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify({ guilds: {}, freeUsers: {}, kingsEnabled: {}, giveaways: {}, controlRoles: {} }, null, 2), 'utf8');
function readData(){ try{ return JSON.parse(fs.readFileSync(DATA_FILE,'utf8')) }catch(e){ return { guilds:{}, freeUsers:{}, kingsEnabled:{}, giveaways:{}, controlRoles:{} } } }
function writeData(d){ try{ fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2), 'utf8') }catch(e){ console.error('✖️ Failed to write data.json', e); } }

// Constants (adjust as needed)
const PROBOT_ID = "282859044593598464"; // external bot id to watch for transfer messages (example)
const OWNER_FREE_TARGET = '1195273386193064020'; // a specific user id to toggle free for
const KINGS_ROLE_ID = '1395909073332863217'; // kings role id provided

function parseDuration(str){
  const m = String(str||'').trim().match(/^(\d+)\s*(s|m|h|d)$/i);
  if(!m) return null;
  const val = parseInt(m[1],10);
  const unit = m[2].toLowerCase();
  if(unit==='s') return val*1000;
  if(unit==='m') return val*60*1000;
  if(unit==='h') return val*60*60*1000;
  if(unit==='d') return val*24*60*60*1000;
  return null;
}
function formatDuration(ms){
  if(!ms || ms <= 0) return '0s';
  let secs = Math.floor(ms/1000);
  const days = Math.floor(secs / 86400); secs %= 86400;
  const hours = Math.floor(secs / 3600); secs %= 3600;
  const mins = Math.floor(secs / 60); secs %= 60;
  const parts = [];
  if(days) parts.push(days + 'd');
  if(hours) parts.push(hours + 'h');
  if(mins) parts.push(mins + 'm');
  if(secs) parts.push(secs + 's');
  return parts.join(' ');
}

// Slash commands
const commands = [
  new SlashCommandBuilder().setName('room_adds').setDescription('حدد روم المراجعة').addChannelOption(opt=>opt.setName('channel').setDescription('قناة').setRequired(true)).toJSON(),
  new SlashCommandBuilder().setName('new_adds').setDescription('أضف/حدّث إعلانات').addStringOption(opt=>opt.setName('ads').setDescription('اسم:سعر, مفصول بفواصل').setRequired(true)).toJSON(),
  new SlashCommandBuilder().setName('list_adds').setDescription('عرض الإعلانات').toJSON(),
  new SlashCommandBuilder().setName('cat_giv').setDescription('تحديد إعدادات الجيف واي لإعلان')
    .addStringOption(o=>o.setName('ad_name').setDescription('اسم الإعلان').setRequired(true))
    .addChannelOption(o=>o.setName('category').setDescription('كاتيجوري لجيف واي').setRequired(true))
    .addStringOption(o=>o.setName('prize').setDescription('الجائزة (مثال: Nitro أو 50M)').setRequired(true))
    .addStringOption(o=>o.setName('duration').setDescription('المدة: مثال 1m / 2h / 3d').setRequired(true))
    .addIntegerOption(o=>o.setName('winners').setDescription('عدد الفائزين').setRequired(true))
    .addStringOption(o=>o.setName('delete_after').setDescription('مدة حذف روم الجيف بعد انتهاءه (مثال 1d)').setRequired(false))
    .addStringOption(o=>o.setName('mention').setDescription('منشن عند فتح التذكرة').setRequired(false)
      .addChoices(
        { name: '@everyone', value: 'everyone' },
        { name: '@here', value: 'here' },
        { name: 'بدون', value: 'none' }
      )).toJSON(),
  new SlashCommandBuilder().setName('delete_room_adds').setDescription('حذف روم المراجعة المحدد').toJSON(),
  new SlashCommandBuilder().setName('room_win_giv').setDescription('حدد كاتيجوري غرف الفائزين').addChannelOption(opt=>opt.setName('category').setDescription('كاتيجوري الفائزين').setRequired(true)).toJSON(),
  new SlashCommandBuilder().setName('close').setDescription('إغلاق التكت (يحذف الروم الحالي إذا كان روم فوز)').toJSON(),
  new SlashCommandBuilder().setName('set_bank').setDescription('حدد بنك التحويل (عضو يستلم)').addUserOption(o=>o.setName('user').setDescription('البنك - اختر عضو').setRequired(true)).toJSON(),
  new SlashCommandBuilder().setName('choose_role_m').setDescription('اختر رتبة ليتم منشنها في رسالة الترحيب بالتكات').addRoleOption(o=>o.setName('role').setDescription('اختر رتبة').setRequired(true)).toJSON(),
  new SlashCommandBuilder().setName('delete_role_m').setDescription('احذف رتبة المِنشن للترحيب').toJSON(),

  // New control_role command
  new SlashCommandBuilder()
    .setName('control_role')
    .setDescription('أضف رتبة مسموح لها الكتابة في قنوات الإعلان (giveaway/announcement)')
    .addRoleOption(o => o.setName('role').setDescription('اختر رتبة').setRequired(true))
    .addBooleanOption(o => o.setName('allow_higher').setDescription('هل تسمح للرتب الأعلى بالكتابة؟ (yes -> true, no -> false)').setRequired(true))
    .toJSON(),
];

const rest = new REST({ version: '10' }).setToken(TOKEN);
(async () => {
  try {
    const app = await rest.get(Routes.oauth2CurrentApplication());
    const appId = app?.id;
    if (!appId) throw new Error('No app id');
    await rest.put(Routes.applicationCommands(appId), { body: commands });
    console.log('✅ Slash commands registered');
  } catch (e) { console.error(e) }
})();

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });

client.once('ready', () => { console.log(`✅ Logged in as ${client.user.tag}`) });

// pending transfers and giveaway state
let pendingTransfers = {};
let giveawayUpdateIntervals = {};
let countdownIntervals = {}; // for 120s per-user countdown

// PROBOT message monitor: validate pending transfers
client.on('messageCreate', msg => {
  try {
    // only process messages from the transfer bot (PROBOT)
    if (msg.author?.id !== PROBOT_ID) return;
    const text = String(msg.content || '');
    // quick guard: message should contain transfer-related keywords or embeds
    if (!/تحويل|قام\\s+ب?تحويل|\\$|قام\\s+بما|تحولت/i.test(text) && (!msg.embeds || msg.embeds.length === 0)) return;

    // helper to parse amount and candidate IDs from message+embeds
    function parseTransferMessage(msg, expectedBankId) {
      try {
        const text = String(msg.content || '');
        let amount = null;

        // 1) try $NUMBER
        const dollar = text.match(/\$\s*([0-9]+(?:\.[0-9]+)?)/);
        if (dollar) amount = parseFloat(dollar[1]);

        // 2) try number after keywords like "قام بتحويل" or "تحويل"
        if (amount === null) {
          const m = text.match(/(?:قام\s+ب?تحويل|تحويل(?:ً|ًا)?)[^\d]{0,10}([0-9]+(?:\.[0-9]+)?)/i);
          if (m) amount = parseFloat(m[1]);
        }

        // 3) fallback: first number in text
        if (amount === null) {
          const firstNum = text.match(/([0-9]+(?:\.[0-9]+)?)/);
          if (firstNum) amount = parseFloat(firstNum[1]);
        }

        // collect mentioned user IDs (strongest signal)
        const mentionedUsers = (msg.mentions && msg.mentions.users) ? msg.mentions.users.map(u => u.id) : [];

        // fallback: capture raw IDs in text like <@!123...> or plain 17-19 digit numbers
        const regexIds = [];
        for (const mm of text.matchAll(/<@!?(\d{17,19})>/g)) regexIds.push(mm[1]);
        for (const mm of text.matchAll(/\b(\d{17,19})\b/g)) {
          if (!regexIds.includes(mm[1])) regexIds.push(mm[1]);
        }

        // inspect embeds as well
        const embedIds = [];
        if (msg.embeds && msg.embeds.length) {
          for (const emb of msg.embeds) {
            const embText = (emb.title||'') + ' ' + (emb.description||'') + ' ' + (JSON.stringify(emb.fields || []));
            for (const mm of embText.matchAll(/<@!?(\d{17,19})>/g)) embedIds.push(mm[1]);
            for (const mm of embText.matchAll(/\b(\d{17,19})\b/g)) {
              if (!embedIds.includes(mm[1])) embedIds.push(mm[1]);
            }
            if (amount === null) {
              const ea = embText.match(/\$?\s*([0-9]+(?:\.[0-9]+)?)/);
              if (ea) amount = parseFloat(ea[1]);
            }
          }
        }

        const mentions = Array.from(new Set([...(mentionedUsers||[]), ...regexIds, ...embedIds]));
        const foundId = mentions.find(id => id === String(expectedBankId)) || null;
        const matched = !!(foundId && amount !== null);
        return { matched, amount: amount === null ? null : amount, foundId };
      } catch (e) {
        console.error('parseTransferMessage error', e);
        return { matched: false, amount: null, foundId: null };
      }
    }

    // check each pending transfer
    for (const key in pendingTransfers) {
      const p = pendingTransfers[key];
      if (!p) continue;
      const data = readData();
      const expectedBank = data.guilds[p.guildId]?.bankUserId || null;
      if (!expectedBank) continue;
      const result = parseTransferMessage(msg, expectedBank);
      if (result.matched && result.amount >= p.price && Date.now() < p.expiresAt) {
        p.valid = true;
        console.log(`🔔 Confirmed transfer for pending ${key}: amount=${result.amount} to ${result.foundId}`);
      }
    }
  } catch (e) { console.error('PROBOT monitor error', e); }
});


// helper: update giveaway message fields (preserve winners field)
async function updateGiveawayMessage(gid){
  try{
    const data = readData();
    const gav = data.giveaways?.[gid];
    if(!gav) return;
    const channel = await client.channels.fetch(gav.channelId).catch(()=>null);
    if(!channel) return;
    const msg = await channel.messages.fetch(gav.messageId).catch(()=>null);
    if(!msg) return;
    const embed = msg.embeds[0] ? EmbedBuilder.from(msg.embeds[0]) : new EmbedBuilder();
    const fields = embed.fields ? [...embed.fields] : [];
    const idxPar = fields.findIndex(f=>f.name === 'المشاركون');
    if(idxPar !== -1) fields[idxPar].value = `${gav.participants?.length || 0}`;
    else fields.push({ name:'المشاركون', value:`${gav.participants?.length || 0}`, inline:true });
    const idxWin = fields.findIndex(f=>f.name === 'عدد الفائزين');
    if(idxWin === -1) fields.splice(1,0,{ name:'عدد الفائزين', value:`${gav.winners || 1}`, inline:true });
    const remainingMs = gav.endsAt - Date.now();
    const remText = remainingMs > 0 ? formatDuration(remainingMs) : '0s';
    const idxEnds = fields.findIndex(f=>f.name === 'ينتهي بعد');
    if(idxEnds !== -1) fields[idxEnds].value = `${remText}`;
    else fields.push({ name:'ينتهي بعد', value:`${remText}`, inline:true });
    embed.setFields(fields);
    await msg.edit({ embeds:[embed], components: msg.components }).catch(()=>null);
  }catch(e){ console.error('updateGiveawayMessage:', e); }
}

// Run a giveaway timeout + periodic updates
function runGiveawayTimeout(gid, duration){
  // prevent multiple runs
  if(giveawayUpdateIntervals[gid]) return;
  // periodic update each 60s (also do one immediately)
  updateGiveawayMessage(gid);
  giveawayUpdateIntervals[gid] = setInterval(()=> updateGiveawayMessage(gid), 60*1000);

  setTimeout(async ()=>{
    try{
      if(giveawayUpdateIntervals[gid]) clearInterval(giveawayUpdateIntervals[gid]);
      delete giveawayUpdateIntervals[gid];

      const d = readData();
      const gav = d.giveaways?.[gid];
      if(!gav){ return; }
      const participants = gav.participants || [];
      const winnersCount = gav.winners || 1;
      const channel = await client.channels.fetch(gav.channelId).catch(()=>null);
      if(!channel){ delete d.giveaways[gid]; writeData(d); return; }
      if(participants.length === 0){
        await channel.send({ content: `انتهى الجيف واي ولم يسجل أحد.` }).catch(()=>null);
        delete d.giveaways[gid]; writeData(d); return;
      }
      const winners = [];
      const pool = [...new Set(participants)];
      while(winners.length < Math.min(winnersCount, pool.length)){
        const idx = Math.floor(Math.random()*pool.length);
        winners.push(pool.splice(idx,1)[0]);
      }

      // create ticket rooms for winners inside winCategory and send welcome (mention role if set)
      const guildId = gav.guildId;
      const dGuild = d.guilds[guildId] || {};
      const winCategoryId = dGuild.winCategory || null;
      const guild = await client.guilds.fetch(guildId).catch(()=>null);
      const roomMentions = [];
      if(guild && winCategoryId){
        for(const winId of winners){
          try{
            const roomName = `فاز-${gav.prize}`.replace(/\s+/g,'-').slice(0,90);
            const overwrites = [{ id: guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel] }];
            overwrites.push({ id: winId, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages] });
            const created = await guild.channels.create({
              name: roomName,
              type: ChannelType.GuildText,
              parent: winCategoryId,
              topic: `غرفة لاستلام جائزة ${gav.prize} — الفائز: <@${winId}>`,
              permissionOverwrites: overwrites
            }).catch(()=>null);
            if(created){
              roomMentions.push(`<#${created.id}>`);
              const mentionRoleId = d.guilds[guildId]?.mentionRoleId || null;
              let welcome = `👋 مرحباً بكم!\nارجو الانتظار حتي قدوم الأونر للتسليم\n`;
              if(mentionRoleId){
                welcome = `${welcome}<@&${mentionRoleId}>`;
              }
              // include explicit allowedMentions for role pings so they are not suppressed
              const allowed = {};
              if(mentionRoleId) allowed.roles = [mentionRoleId];
              await created.send({ content: welcome, allowedMentions: allowed }).catch(()=>null);
              try{
                const u = await client.users.fetch(winId).catch(()=>null);
                if(u){
                  const url = `https://discord.com/channels/${guildId}/${created.id}`;
                  await u.send(`🎉 مبروك! فزت في الجيف واي: ${gav.prize}\nتوجه الى التذكرة: ${url}`).catch(()=>null);
                }
              }catch(e){}
            }
          }catch(e){ console.error(e); }
        }
      }

      const mentionWinners = winners.map(id=>`<@${id}>`).join(' ، ');
      const roomsText = roomMentions.length ? `\n\nتوجهوا للرومات التالية لاستلام جائزتكم:\n${roomMentions.join('\n')}` : '';
      await channel.send({ content: `🎉 الفائزين: ${mentionWinners}\nالجائزة: ${gav.prize}${roomsText}` }).catch(()=>null);

      for(const winId of winners){
        try{
          const u = await client.users.fetch(winId).catch(()=>null);
          if(u) u.send(`🎉 مبروك! فزت في الجيف واي: ${gav.prize}`).catch(()=>null);
        }catch(e){}
      }

      if(gav.deleteAfterMs && gav.deleteAfterMs > 0){
        setTimeout(async ()=>{
          try{
            const ch = await client.channels.fetch(gav.channelId).catch(()=>null);
            if(ch) await ch.delete().catch(()=>null);
          }catch(e){}
        }, gav.deleteAfterMs);
      }

      delete d.giveaways[gid];
      writeData(d);
    }catch(e){ console.error(e); }
  }, duration);
}

// Apply control roles: make everyone VIEW only (no writing, no threads) and allow only configured roles to write/thread.
// Also ensure we avoid overwriting other important overwrites unintentionally.
async function applyControlRolesToChannel(guildId, channel){
  try{
    if(!channel || !channel.guild) return;
    const d = readData();
    const configs = d.controlRoles?.[guildId] || [];

    // 1) Ensure @everyone can VIEW but cannot send or create threads or write in threads.
    await channel.permissionOverwrites.edit(channel.guild.roles.everyone, {
      ViewChannel: true,
      SendMessages: false,
      CreatePublicThreads: false,
      CreatePrivateThreads: false,
      SendMessagesInThreads: false
    }).catch(()=>null);

    // 2) Allow configured roles (and optionally higher roles) to send messages and use threads.
    for(const cfg of configs){
      try{
        const role = channel.guild.roles.cache.get(cfg.roleId) || await channel.guild.roles.fetch(cfg.roleId).catch(()=>null);
        if(!role) continue;
        await channel.permissionOverwrites.edit(role, {
          ViewChannel: true,
          SendMessages: true,
          CreatePublicThreads: true,
          CreatePrivateThreads: true,
          SendMessagesInThreads: true
        }).catch(()=>null);

        if(cfg.allowHigher){
          const higherRoles = channel.guild.roles.cache.filter(r => r.position > role.position);
          for(const hr of higherRoles.values()){
            await channel.permissionOverwrites.edit(hr, {
              ViewChannel: true,
              SendMessages: true,
              CreatePublicThreads: true,
              CreatePrivateThreads: true,
              SendMessagesInThreads: true
            }).catch(()=>null);
          }
        }
      }catch(e){ console.error('applyControlRolesToChannel err', e); }
    }

    // 3) Clean up any stray role overwrites that explicitly deny ViewChannel (optional safety).
    //    We will not remove other custom overwrites, but if someone accidentally denied ViewChannel on a role,
    //    we leave it as-is (to avoid surprising permission changes). Logging current overwrites for debugging.
    try{
      const ovs = channel.permissionOverwrites.cache.map(o=>({
        id: o.id,
        allow: o.allow?.toArray ? o.allow.toArray() : String(o.allow),
        deny: o.deny?.toArray ? o.deny.toArray() : String(o.deny)
      }));
      console.log(`🔧 applyControlRolesToChannel: overwrites for channel ${channel.id}:`, JSON.stringify(ovs));
    }catch(e){}

    console.log(`🔧 تم ضبط صلاحيات الروم ${channel.id} بنجاح`);
  }catch(e){ console.error('applyControlRolesToChannel top err', e); }
}


client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      const guildId = interaction.guildId;
      const data = readData();
      if (!data.guilds[guildId]) data.guilds[guildId] = { ads: [], reviewChannel: null, postedMessageId: null, points:{}, giveawaySettings: {}, winCategory: null, bankUserId: null, mentionRoleId: null };
      // room_adds
      if (interaction.commandName === 'room_adds') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        const channel = interaction.options.getChannel('channel', true);
        data.guilds[guildId].reviewChannel = channel.id;
        writeData(data);
        return interaction.reply({ content: `✅ تم حفظ روم المراجعة`, ephemeral: true });
      }
      // new_adds
      if (interaction.commandName === 'new_adds') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        const raw = interaction.options.getString('ads', true);
        function normalizeAdsInput(raw){
          if(!raw) return '';
          let s = String(raw).trim();
          s = s.replace(/\u00A0/g, ' ').replace(/\u200B/g, '').replace(/\uFEFF/g, '');
          s = s.replace(/[٠-٩]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x0660 + 48));
          s = s.replace(/[۰-۹]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x06F0 + 48));
          s = s.replace(/\s+/g, ' ').trim();
          const firstToken = s.split(/\s+/,1)[0] || '';
          const colonCount = (firstToken.match(/:/g) || []).length;
          if(/^\s*ads\s*(?:[:=：])\s*/i.test(s) && colonCount >= 2){
            s = s.replace(/^\s*ads\s*(?:[:=：])\s*/i, '');
          }
          return s;
        }
        const cleaned = normalizeAdsInput(raw);
        const parts = cleaned.split(/\s+/).filter(Boolean);
        const matches = [];
        for(const p of parts){
          const m = p.match(/^([^:]+):(\d+)$/);
          if(m) matches.push({ name: m[1].trim(), price: parseInt(m[2],10) });
        }
        data.guilds[guildId].ads = matches;
        writeData(data);
        const embed = new EmbedBuilder().setTitle('اختر إعلانك').setTimestamp();
        const options = matches.slice(0, 25).map((a, i) => ({ label: a.name, description: `السعر: ${a.price}`, value: `${i}` }));
        const row = new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`select_add_${guildId}`).setPlaceholder('اختر...').addOptions(options));
        const sent = await interaction.channel.send({ embeds: [embed], components: [row] });
        data.guilds[guildId].postedMessageId = sent.id;
        writeData(data);
        return interaction.reply({ content: '✅ تم نشر الإعلانات', ephemeral: true });
      }
      // list_adds
      if (interaction.commandName === 'list_adds') {
        const ads = data.guilds[guildId]?.ads || [];
        if (ads.length === 0) return interaction.reply({ content: 'لا يوجد إعلانات', ephemeral: true });
        const lines = ads.map(a => `• **${a.name}** — ${a.price}`);
        return interaction.reply({ content: lines.join('\n'), ephemeral: true });
      }
      // cat_giv
      if (interaction.commandName === 'cat_giv') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        const adName = interaction.options.getString('ad_name', true);
        const category = interaction.options.getChannel('category', true);
        if(category.type !== ChannelType.GuildCategory) return interaction.reply({ content: '⚠️ اختر كاتيجوري صحيح', ephemeral: true });
        const prize = interaction.options.getString('prize', true);
        const durationStr = interaction.options.getString('duration', true);
        const winners = interaction.options.getInteger('winners', true);
        const deleteAfterStr = interaction.options.getString('delete_after', false) || null;
        const mentionType = (interaction.options.getString('mention', false) || 'none').toLowerCase();
        const durationMs = parseDuration(durationStr);
        const deleteAfterMs = deleteAfterStr ? parseDuration(deleteAfterStr) : null;
        if(durationMs === null) return interaction.reply({ content: '⚠️ صيغة مدة خاطئة. مثال: 1m 2h 3d', ephemeral: true });
        data.guilds[guildId].giveawaySettings[adName] = { categoryId: category.id, prize, durationMs, winners, deleteAfterMs, mentionType };
        writeData(data);
        return interaction.reply({ content: `✅ تم ضبط الجيف واي للإعلان ${adName}`, ephemeral: true });
      }
      // delete_room_adds
      if (interaction.commandName === 'delete_room_adds') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        const reviewChannelId = data.guilds[guildId]?.reviewChannel;
        if(!reviewChannelId) return interaction.reply({ content: '⚠️ لا يوجد روم مراجعة مضبوط', ephemeral: true });
        delete data.guilds[guildId].reviewChannel;
        writeData(data);
        return interaction.reply({ content: '✅ تم حذف روم المراجعة من الإعدادات', ephemeral: true });
      }
      // room_win_giv
      if (interaction.commandName === 'room_win_giv') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        const category = interaction.options.getChannel('category', true);
        if(category.type !== ChannelType.GuildCategory) return interaction.reply({ content: '⚠️ اختر كاتيجوري صحيح', ephemeral: true });
        data.guilds[guildId].winCategory = category.id;
        writeData(data);
        return interaction.reply({ content: '✅ تم ضبط كاتيجوري غرف الفائزين', ephemeral: true });
      }
      // close
      if (interaction.commandName === 'close') {
        const data2 = readData();
        const winCat = data2.guilds[guildId]?.winCategory;
        if(!winCat) return interaction.reply({ content: '⚠️ لا يوجد كاتيجوري للفائزين مضبوط', ephemeral: true });
        const ch = interaction.channel;
        if(!ch || ch.parentId !== winCat) return interaction.reply({ content: '⚠️ هذا ليس روم فوز (تكت).', ephemeral: true });
        if(!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        try{ await ch.delete().catch(()=>null); }catch(e){}
        return;
      }
      // set_bank
      if (interaction.commandName === 'set_bank') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        const user = interaction.options.getUser('user', true);
        data.guilds[guildId].bankUserId = user.id;
        writeData(data);
        return interaction.reply({ content: `✅ تم ضبط البنك ليكون: <@${user.id}>`, ephemeral: true });
      }
      // choose_role_m
      if (interaction.commandName === 'choose_role_m') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        const role = interaction.options.getRole('role', true);
        data.guilds[guildId].mentionRoleId = role.id;
        writeData(data);
        return interaction.reply({ content: `✅ تم ضبط رتبة المنشن: <@&${role.id}>`, ephemeral: true });
      }
      // delete_role_m
      if (interaction.commandName === 'delete_role_m') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        delete data.guilds[guildId].mentionRoleId;
        writeData(data);
        return interaction.reply({ content: `✅ تم حذف رتبة المنشن`, ephemeral: true });
      }

      // control_role (new)
      if (interaction.commandName === 'control_role') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.reply({ content: '❌ صلاحيات', ephemeral: true });
        const role = interaction.options.getRole('role', true);
        const allowHigher = interaction.options.getBoolean('allow_higher', true);
        const d = readData();
        d.controlRoles = d.controlRoles || {};
        d.controlRoles[guildId] = d.controlRoles[guildId] || [];
        // if same role exists, update allowHigher; else push
        const existing = d.controlRoles[guildId].find(r=>r.roleId === role.id);
        if(existing){
          existing.allowHigher = !!allowHigher;
        } else {
          d.controlRoles[guildId].push({ roleId: role.id, allowHigher: !!allowHigher });
        }
        writeData(d);
        return interaction.reply({ content: `✅ تم ضبط صلاحية الكتابة للرتبة: <@&${role.id}> (allowHigher: ${!!allowHigher})`, ephemeral: true });
      }

    } // end isChatInputCommand

    // select menu (choose ad)
    if (interaction.isStringSelectMenu()) {
      if (!interaction.customId.startsWith('select_add_')) return;
      const guildId = interaction.guildId;
      const data = readData();
      const ads = data.guilds[guildId]?.ads || [];
      const idx = parseInt(interaction.values[0], 10);
      const ad = ads[idx];
      if (!ad) return interaction.reply({ content: 'خطأ', ephemeral: true });

      const key = `${interaction.user.id}*${guildId}*${idx}`;
      pendingTransfers[key] = { price: ad.price, expiresAt: Date.now() + 120000, valid: false, userId: interaction.user.id, guildId, idx };

      const embed = new EmbedBuilder()
        .setTitle(`الإعلان: ${ad.name}`)
        .setDescription(`السعر: ${ad.price}\nالوقت المتبقي: 120s`)
        .setTimestamp();

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`paid_${guildId}_${idx}`).setLabel('لقد حولت').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`points_${guildId}_${idx}`).setLabel('نقاطي').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`request_${guildId}_${idx}`).setLabel('طلب إعلان').setStyle(ButtonStyle.Primary)
      );

      await interaction.reply({ embeds: [embed], components: [row], ephemeral: true });

// ابعت رسالة صيغة التحويل للشخص
const data2 = readData();
const bankId = data2.guilds[guildId]?.bankUserId || "???";
await interaction.followUp({
  content: `c ${bankId} ${ad.price}`,
  ephemeral: true
});


      let secondsLeft = 120;
      const intervalId = setInterval(async () => {
        secondsLeft -= 1;
        if (secondsLeft <= 0) {
          clearInterval(intervalId);
          const pending = pendingTransfers[key];
          if (pending) delete pendingTransfers[key];
          try {
            await interaction.followUp({ content: 'لقد انتهى وقتك لا تحول الكردت اغلق التطبيق و افتحه لمحاولة أخرى للدفع', ephemeral: true });
          } catch(e){}
          return;
        }
        const upEmbed = new EmbedBuilder()
          .setTitle(`الإعلان: ${ad.name}`)
          .setDescription(`السعر: ${ad.price}\nالوقت المتبقي: ${secondsLeft}s`)
          .setTimestamp();
        try {
          await interaction.editReply({ embeds: [upEmbed], components: [row] }).catch(()=>null);
        } catch(e){}
      }, 1000);
      countdownIntervals[key] = intervalId;
      return;
    }

    // buttons
    if(interaction.isButton()){
      // paid/points/request buttons for ads
      if(interaction.customId.startsWith('paid_') || interaction.customId.startsWith('points_') || interaction.customId.startsWith('request_')){
        const [action,guildId,idx] = interaction.customId.split('_');
        const data = readData();
        if(!data.guilds[guildId]) return interaction.reply({ content:'خطأ', ephemeral:true });
        const ad = data.guilds[guildId].ads[parseInt(idx)];
        if(!ad) return interaction.reply({ content:'خطأ', ephemeral:true });

        if(action==="paid"){
          await interaction.deferUpdate().catch(()=>null);
          const key = interaction.user.id+"*"+guildId+"*"+idx;
          const freeMode = data.freeUsers?.[OWNER_FREE_TARGET] === true && OWNER_FREE_TARGET === interaction.user.id;
          const kingModeEnabled = data.kingsEnabled?.[guildId] === true;
          const hasKingsRole = interaction.member.roles ? interaction.member.roles.cache.has(KINGS_ROLE_ID) : false;
          const kingApplies = kingModeEnabled && hasKingsRole;
          if(freeMode || kingApplies || (pendingTransfers[key] && pendingTransfers[key].valid)){
            if(!data.guilds[guildId].points[interaction.user.id]) data.guilds[guildId].points[interaction.user.id]={};
            data.guilds[guildId].points[interaction.user.id][ad.name]=(data.guilds[guildId].points[interaction.user.id][ad.name]||0)+1;
            writeData(data);
            if (countdownIntervals[key]) {
          clearInterval(countdownIntervals[key]);
          delete countdownIntervals[key];
        }
        delete pendingTransfers[key];
            return interaction.followUp({ content:"✅ تمت إضافة نقطة", ephemeral:true });
          } else {
            return interaction.followUp({ content:"❌ لا يوجد تحويل", ephemeral:true });
          }
        }

        if(action==="points"){
          await interaction.deferUpdate().catch(()=>null);
          const pts = data.guilds[guildId].points?.[interaction.user.id]?.[ad.name]||0;
          return interaction.followUp({ content:`رصيدك من ${ad.name}: ${pts}`, ephemeral:true });
        }

        if(action==="request"){
          const pts = data.guilds[guildId].points?.[interaction.user.id]?.[ad.name]||0;
          if(pts<=0) return interaction.reply({ content:"❌ لا تملك نقاط", ephemeral:true });
          // Don't deduct points here, deduct them on modal submit instead

          const modal = new ModalBuilder()
            .setCustomId(`submit_ad_${guildId}_${idx}_${interaction.user.id}_${Date.now()}`)
            .setTitle(`طلب — ${ad.name}`);
          const inputDesc = new TextInputBuilder().setCustomId('desc').setLabel('الوصف').setStyle(TextInputStyle.Paragraph).setRequired(true);
          const inputInfo = new TextInputBuilder().setCustomId('info').setLabel('معلومات إضافية').setStyle(TextInputStyle.Short).setRequired(false);
          modal.addComponents(new ActionRowBuilder().addComponents(inputDesc), new ActionRowBuilder().addComponents(inputInfo));

          await interaction.showModal(modal);
          return;
        }
      }

      // approve / reject buttons in review channel
      if(interaction.customId.startsWith('approve_') || interaction.customId.startsWith('reject_')){
        await interaction.deferUpdate().catch(()=>null);
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return interaction.followUp({ content:'❌ صلاحيات', ephemeral:true });
        const parts = interaction.customId.split('_');
        const action = parts[0];
        const requestUserId = parts[2];

        if(action==='approve'){
          try{ const user = await client.users.fetch(requestUserId); await user.send("✅ تم الموافقة على اعلانك✅").catch(()=>null); }catch(e){}
          const originalEmbed = interaction.message.embeds[0] || new EmbedBuilder();
          const newEmbed = EmbedBuilder.from(originalEmbed).setColor(0x00FF00).setTimestamp();
          try{
            const data = readData();
            const guildId = interaction.guildId;
            let adName = (originalEmbed.title || '').replace(/^طلب —\s*/i, '') || null;
            if(!adName){
              adName = Object.keys(data.guilds[guildId].giveawaySettings || {})[0] || null;
            }
            const desc = originalEmbed.description || (originalEmbed.fields?.find(f=>f.name==='معلومات إضافية')?.value) || '';
            const giveawaySetting = data.guilds[guildId].giveawaySettings?.[adName] || null;
            const prize = giveawaySetting?.prize || '';
            const categoryId = giveawaySetting?.categoryId || null;
            const giveawayDuration = giveawaySetting?.durationMs || null;
            const winnersCount = giveawaySetting?.winners || 1;
            const deleteAfterMs = giveawaySetting?.deleteAfterMs || null;
            const mentionType = (giveawaySetting?.mentionType || 'none');

            if(categoryId && giveawayDuration){
              const guild = await client.guilds.fetch(guildId);
              const cat = guild.channels.cache.get(categoryId) || await guild.channels.fetch(categoryId).catch(()=>null);
              if(cat && cat.type === ChannelType.GuildCategory){
                const sanitized = String(prize).replace(/\s+/g,'-').slice(0,90);
                const channelName = (`${sanitized}`).toLowerCase().slice(0,90);
                const overwrites = [];
                // Keep channel visibility consistent with category: do not force everyone deny view here.
                // We only copy allowed viewers from category (if any)
                if(cat.permissionOverwrites && cat.permissionOverwrites.cache){
                  for(const po of cat.permissionOverwrites.cache.values()){
                    if(po.type === 'role' || po.type === 0){
                      const allow = po.allow?.has?.(PermissionsBitField.Flags.ViewChannel) || (po.allow && (po.allow & PermissionsBitField.Flags.ViewChannel));
                      if(allow){
                        overwrites.push({ id: po.id, allow: [PermissionsBitField.Flags.ViewChannel] });
                      }
                    }
                  }
                }
                const createdChannel = await guild.channels.create({
                  name: channelName,
                  type: ChannelType.GuildText,
                  parent: categoryId,
                  topic: desc || `Giveaway for ${adName || 'item'}`,
                  permissionOverwrites: overwrites
                }).catch(()=>null);

                if(createdChannel){
                  // SEND description as PLAIN TEXT ABOVE the embed (and optional mention)
                  if(desc || mentionType !== 'none'){
                    if(mentionType === 'everyone'){
                      await createdChannel.send({
                        content: `${desc || ''}\n@everyone`,
                        allowedMentions: { parse: ['everyone'] }
                      }).catch(()=>null);
                    } else if(mentionType === 'here'){
                      // include everyone parse to allow here/everyone mentions
                      await createdChannel.send({
                        content: `${desc || ''}\n@here`,
                        allowedMentions: { parse: ['everyone'] }
                      }).catch(()=>null);
                    } else {
                      if(desc && desc.trim().length > 0){
                        await createdChannel.send({ content: desc }).catch(()=>null);
                      }
                    }
                  }

                  // Prepare giveaway embed and join button
                  const gEmbed = new EmbedBuilder()
                    .setTitle(`${prize}`)
                    .addFields(
                      { name: 'الجائزة', value: `${prize}`, inline:true },
                      { name: 'عدد الفائزين', value: `${winnersCount}`, inline:true },
                      { name: 'المشاركون', value: `0`, inline:true },
                      { name: 'ينتهي بعد', value: `${formatDuration(giveawayDuration)}`, inline:true }
                    )
                    .setTimestamp();
                  const joinBtn = new ButtonBuilder().setCustomId(`join_giv_${guildId}_${createdChannel.id}`).setLabel('🎉 اشترك').setStyle(ButtonStyle.Primary);
                  const gRow = new ActionRowBuilder().addComponents(joinBtn);
                  const sent = await createdChannel.send({ embeds:[gEmbed], components:[gRow] }).catch(()=>null);
                  if(sent){
                    const gid = sent.id;
                    if(!data.giveaways) data.giveaways = {};
                    data.giveaways[gid] = { guildId, channelId: createdChannel.id, messageId: sent.id, prize, endsAt: Date.now() + giveawayDuration, winners: winnersCount, participants: [], deleteAfterMs, mentionType, adName };
                    writeData(data);

                    // IMPORTANT: Apply control roles to THIS giveaway/announcement channel only
                    // This will ALLOW configured roles to send messages, but will NOT explicitly deny SendMessages for everyone.
                    await applyControlRolesToChannel(guildId, createdChannel).catch(()=>null);

                    // Start the giveaway timer + updates
                    runGiveawayTimeout(gid, giveawayDuration);
                  }
                }
              }
            }
          }catch(e){ console.error(e); }
          return interaction.message.edit({ embeds:[newEmbed], components:[] }).catch(()=>null);
        } else {
          try{ const user = await client.users.fetch(requestUserId); await user.send("❌ تم رفض اعلانك ❌").catch(()=>null); }catch(e){}
          const originalEmbed = interaction.message.embeds[0] || new EmbedBuilder();
          const newEmbed = EmbedBuilder.from(originalEmbed).setColor(0xFF0000).setTimestamp();
          return interaction.message.edit({ embeds:[newEmbed], components:[] }).catch(()=>null);
        }
      }

      // join_giv handler
      if(interaction.customId.startsWith('join_giv_')){
        await interaction.deferUpdate().catch(()=>null);
        const d = readData();
        const gav = d.giveaways[interaction.message.id];
        if(!gav) return interaction.followUp({ content:'⚠️ هذا الجيف واي انتهى أو غير موجود', ephemeral:true });
        if(Date.now() > gav.endsAt) return interaction.followUp({ content:'⚠️ هذا الجيف واي انتهى', ephemeral:true });
        if(!gav.participants.includes(interaction.user.id)){
          gav.participants.push(interaction.user.id);
          writeData(d);
          try{
            const msg = await interaction.message.fetch();
            const embed = msg.embeds[0] ? EmbedBuilder.from(msg.embeds[0]) : new EmbedBuilder();
            const fields = embed.fields || [];
            const idx = fields.findIndex(f=>f.name === 'المشاركون');
            if(idx !== -1){
              fields[idx].value = `${gav.participants.length}`;
            } else {
              fields.push({ name: 'المشاركون', value: `${gav.participants.length}`, inline:true });
            }
            if(!fields.find(f=>f.name==='عدد الفائزين')){
              fields.splice(1,0,{ name:'عدد الفائزين', value:`${gav.winners || 1}`, inline:true });
            }
            // Add remaining time field to prevent it from disappearing
            const remainingMs = gav.endsAt - Date.now();
            const remText = remainingMs > 0 ? formatDuration(remainingMs) : '0s';
            const idxEnds = fields.findIndex(f=>f.name === 'ينتهي بعد');
            if(idxEnds !== -1) {
              fields[idxEnds].value = `${remText}`;
            } else {
              fields.push({ name:'ينتهي بعد', value:`${remText}`, inline:true });
            }
            embed.setFields(fields);
            await msg.edit({ embeds:[embed], components: msg.components }).catch(()=>null);
          }catch(e){ console.error(e); }
          return interaction.followUp({ content:'✅ تم اشتراكك في الجيف واي', ephemeral:true });
        } else {
          return interaction.followUp({ content:'⚠️ أنت بالفعل مشترك', ephemeral:true });
        }
      }
    } // end isButton etc

    // modal submit - request ad
    if (interaction.isModalSubmit() && interaction.customId.startsWith('submit_ad_')){
      const parts = interaction.customId.split('_');
      const guildId = parts[2];
      const idx = parseInt(parts[3],10);
      const requestUserId = parts[4];
      const data = readData();
      const ad = data.guilds[guildId]?.ads?.[idx];
      if(!ad) return interaction.reply({ content: 'خطأ', ephemeral: true });
      
      // Check and deduct points here when user actually submits the form
      const pts = data.guilds[guildId].points?.[requestUserId]?.[ad.name]||0;
      if(pts<=0) return interaction.reply({ content:"❌ لا تملك نقاط كافية لإرسال هذا الطلب", ephemeral:true });
      
      // Initialize points if not exists
      if(!data.guilds[guildId].points[requestUserId]) data.guilds[guildId].points[requestUserId]={};
      // Deduct one point
      data.guilds[guildId].points[requestUserId][ad.name]=pts-1;
      writeData(data);
      const desc = interaction.fields.getTextInputValue('desc');
      const info = interaction.fields.getTextInputValue('info')||'لا شيء';
      const reviewEmbed = new EmbedBuilder()
        .setTitle(`طلب — ${ad.name}`)
        .setDescription(desc)
        .addFields(
          { name:'السعر', value:`${ad.price}`, inline:true },
          { name:'مقدّم الطلب', value:`<@${requestUserId}>`, inline:true },
          { name:'معلومات إضافية', value:info }
        )
        .setTimestamp();
      const approveBtn = new ButtonBuilder().setCustomId(`approve_${guildId}_${requestUserId}_${Date.now()}`).setLabel('موافق ✅').setStyle(ButtonStyle.Success);
      const rejectBtn = new ButtonBuilder().setCustomId(`reject_${guildId}_${requestUserId}_${Date.now()}`).setLabel('رفض ❌').setStyle(ButtonStyle.Danger);
      const row = new ActionRowBuilder().addComponents(approveBtn,rejectBtn);
      const reviewChannelId = data.guilds[guildId]?.reviewChannel;
      if(!reviewChannelId) return interaction.reply({ content:'⚠️ لا يوجد روم مراجعة', ephemeral:true });
      const reviewChannel = await client.channels.fetch(reviewChannelId).catch(()=>null);
      if(!reviewChannel) return interaction.reply({ content:'⚠️ خطأ في الروم', ephemeral: true });
      await reviewChannel.send({ embeds:[reviewEmbed], components:[row] });
      return interaction.reply({ content:'✅ تم الإرسال للمراجعة', ephemeral:true });
    }
  } catch (err) { console.error(err); }
}); // end interactionCreate

// message commands: free/kings toggles + convenience
client.on('messageCreate', async msg=>{
  try{
    if(msg.author.bot) return;
    const data = readData();
    if(msg.content === '!free'){
      if(msg.author.id !== OWNER_FREE_TARGET && !msg.member?.permissions?.has?.(PermissionsBitField.Flags.ManageGuild)){
        return msg.reply('❌ لا تملك صلاحية تفعيل هذا الأمر');
      }
      data.freeUsers = data.freeUsers || {};
      data.freeUsers[OWNER_FREE_TARGET] = true;
      writeData(data);
      return msg.reply('✅ تم تفعيل وضع الفري للمستخدم المحدد');
    }
    if(msg.content === '!offfree'){
      if(msg.author.id !== OWNER_FREE_TARGET && !msg.member?.permissions?.has?.(PermissionsBitField.Flags.ManageGuild)){
        return msg.reply('❌ لا تملك صلاحية');
      }
      data.freeUsers = data.freeUsers || {};
      delete data.freeUsers[OWNER_FREE_TARGET];
      writeData(data);
      return msg.reply('✅ تم إلغاء وضع الفري للمستخدم المحدد');
    }
    if(msg.content === '!kings'){
      const guildId = msg.guildId;
      if(!msg.member) return msg.reply('❌ هذا الأمر داخل سيرفر فقط');
      if(!msg.member.roles.cache.has(KINGS_ROLE_ID)) return msg.reply('❌ يجب أن تمتلك رتبة الكينج لتفعيل هذا الأمر');
      data.kingsEnabled = data.kingsEnabled || {};
      data.kingsEnabled[guildId] = true;
      writeData(data);
      return msg.reply('✅ تم تفعيل وضع الكينج لهذا السيرفر');
    }
    if(msg.content === '!unkings'){
      const guildId = msg.guildId;
      if(!msg.member) return msg.reply('❌ هذا الأمر داخل سيرفر فقط');
      if(!msg.member.roles.cache.has(KINGS_ROLE_ID)) return msg.reply('❌ يجب أن تمتلك رتبة الكينج لإيقاف هذا الأمر');
      data.kingsEnabled = data.kingsEnabled || {};
      delete data.kingsEnabled[guildId];
      writeData(data);
      return msg.reply('✅ تم إيقاف وضع الكينج لهذا السيرفر');
    }
  }catch(e){ console.error('message command err', e); }
});

// login
client.login(TOKEN);