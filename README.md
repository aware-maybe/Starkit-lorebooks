# 📚Starkit Lorebooks

```
https://github.com/aware-maybe/Starkit-lorebooks
```

To install it, open Extensions in SillyTavern, choose "Install extension", and paste the link above. The settings show up under Extensions as **Starkit Lorebooks**. You can also open them from the magic wand menu next to the chat box. Pick "Chat lorebooks". You can also install it from the Starkit Hangar (https://github.com/aware-maybe/Starkit-Hangar).

⚠️ For now it is only on the testing branch. That is where I try new things first, so it may break and it updates a lot. Type `testing` as the branch when you install it. In the Starkit Hangar, it shows up once you switch to testing. If you're on it, a "Testing" tag shows next to the name in the settings.

**Look.** At the bottom of the settings you can pick how the panel looks, like every Starkit extension. "Space Age" has warm sunset stripes. "Cosmic Arcade" has neon colors and pixel letters. "Classic" follows your SillyTavern theme. The Starkit Hangar can set the look for every Starkit extension at once.

## 📚What it does

This extension does three things.

**Many lorebooks per chat.** SillyTavern lets a chat have only one chat lorebook. With this extension, you can attach as many lorebooks to a chat as you like. They are used only in that chat.

**Folders.** You can sort all your lorebooks into folders, like "Fantasy world" or "Magic systems". You can attach a whole folder to a chat in one click. If you add a book to that folder later, every chat with the folder gets it too.

**Smart recall for every lorebook.** Normally a lorebook entry is only sent when one of its keywords shows up in the chat word for word. Smart recall is the same smart way Starkit Memory Clusters picks memories. It reads the last few messages and gives every entry a score. Then it sends the best ones. It works on the books you attach here. It also works on the lorebooks SillyTavern connects on its own: the chat lorebook, character lorebooks, global lorebooks and the persona lorebook.

**Branches keep their lorebooks.** When you branch a chat, the new branch has the same lorebooks and folders attached. You get a short message that says so.

## 📚Getting started

Open a chat. Open the settings and go to "This chat's lorebooks".

To add one book, pick it in the first list and press "Attach". To add a whole folder, pick it in the second list and press "Attach folder". Then just chat.

To take a book off the chat, press the ✕ next to it. A book that came with a folder has a checkbox instead. Untick it to turn that one book off for this chat only.

The 📖 button opens a book in SillyTavern's World Info editor.

## 📚Folders

The "Folders" section shows all your lorebooks. Type a name and press "New folder" to make one.

To put a book in a folder, use the list next to the book and pick the folder. You can also pick a book from the list at the bottom of a folder and press "Add". A book can be in one folder at a time. Books in no folder are listed under "Not in a folder".

Each folder has a few buttons. 🔗 attaches the whole folder to the chat you have open. The arrows move the folder up or down. The pen renames it. The bin deletes the folder, but your lorebooks are kept.

Use the search box to find a book or folder fast.

## 📚Smart recall

Each book has a button that says **Smart** or **Keyword**. Press it to switch. This choice is the same in every chat.

**Keyword** works the normal SillyTavern way. An entry is sent when its keyword shows up in the chat.

**Smart** gives each entry a score from five things:

1. **Shared words.** How many words it shares with the last few messages. Words like "running" and "run" count as the same word.
2. **Names.** Whether its keys, or other names for the same thing, come up. A name that only a few entries use counts more than a common one. Your name and the character's name don't count, because they are in every scene.
3. **Topic.** Whether its topic was in play in the last few replies.
4. **Importance.** How much the story needs it, from 1 to 10.
5. **Just in play.** Whether it was sent in the last few replies. This helps a scene keep its place. It fades a little with each reply.

An entry is only sent if one of its names comes up, or it shares enough words with the chat. So a scene never gets filled with entries that have nothing to do with it. Keys written as regular expressions, like `/fire ?balls?/i`, still work.

The entries Smart recall picks are handed back to SillyTavern as always-on entries. So each entry still goes where it says in the prompt (its position, depth and order), and SillyTavern's own World Info budget still applies.

Some entries are always left to SillyTavern. These are always-on entries, switched-off entries, vector entries, and memories from Starkit Memory Clusters.

"Preview recall" shows which entries would be sent right now and why. The ticked rows are sent. The rest show how close the next best ones came.

In the "Smart recall" section you can set:

- what new books start as (Smart or Keyword),
- which kinds of lorebooks use Smart recall (attached, chat, character, global, persona),
- how many entries are sent per reply, how many from one book, and how many words in all,
- how many recent messages are searched,
- how much each of the five parts counts.

## 📚Smart tags (optional)

Smart recall works on any lorebook as it is. It works better with smart tags. These are the same extra notes Memory Clusters' memory model writes for each memory.

A model reads each entry once. It writes four things: how important the entry is, its topic, other names for it (like "the old king" for "King Aldric"), and search words (like "sword, blade, weapon"). The tags are saved inside the lorebook, so they go wherever the book goes. If you change an entry later, it gets new tags the next time.

Pick the tag model under "Tag model". "Main API" uses the model you chat with. "Connection profile" uses one of your saved profiles. Then press "Tag this chat's lorebooks". It tells you first how many entries need tags and how many requests that takes. "Stop" stops it at any time.

## 📚Branches

What is attached is saved inside the chat itself. When SillyTavern makes a branch, it copies that along. As a backup, the extension also keeps a list of what each chat has. If a branch ever comes without its lorebooks, they are taken from the chat it was branched from.

When you branch from an earlier message, "just in play" from the replies after that point is cleared. Only what happened in the branch counts.

## 📚Needs

A SillyTavern from 2025 or newer. Older versions can't hand lorebook entries to extensions. If yours is too old, the panel tells you.

## 📚License

AGPL-3.0. The Smart recall scoring and the model connection code come from Starkit Memory Clusters.
