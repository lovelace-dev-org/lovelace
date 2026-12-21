// Teacher chat dashboard: connects to the chat backend's teacher feed
// (ws/teachers/) with a one-use ticket and renders all room traffic of
// the course instance, grouped by room, and lets teachers reply.
(() => {
    // Keep in sync with chat.js CHAT_PORT until this becomes a setting.
    const CHAT_PORT = 8001;
    const SCROLL_SNAP_THRESHOLD_PX = 40;
    const ALL_ROOMS = "-";
    const MAX_MESSAGE_LENGTH = 2000;
    const LENGTH_WARNING_AT = 1800;

    const root = document.getElementById("teacher-chat-root");
    const ticketUrl = root.dataset.ticketUrl;
    const instanceSlug = root.dataset.instanceSlug;
    const roomList = document.getElementById("teacher-rooms-list");
    const feed = document.getElementById("teacher-messages-feed");
    const title = document.getElementById("teacher-conversation-title");
    // Content slug -> human-readable name of this instance, rendered by
    // the dashboard view. Room labels use it, falling back to the slug.
    const exerciseTitles = JSON.parse(
        document.getElementById("teacher-exercise-titles").textContent
    );

    const exerciseUrls = JSON.parse(
        document.getElementById("teacher-exercise-urls").textContent
    );

    const courseName = root.dataset.courseName;
    const instanceName = root.dataset.instanceName;


    const studentNames = JSON.parse(
        document.getElementById("teacher-student-names").textContent
    );
    const input = document.getElementById("teacher-input");
    const sendButton = document.getElementById("teacher-send-button");
    const replyBar = document.getElementById("teacher-reply-bar");
    const replyBarText = document.getElementById("teacher-reply-bar-text");
    const replyCancel = document.getElementById("teacher-reply-cancel");
    const lengthStatus = document.getElementById("teacher-length-status");

    let activeSocket = null;
    let chatUrl = "";
    let replyTarget = null;
    let editTarget = null;
    let selectedRoom = ALL_ROOMS;
    // room name -> { item, unread }
    const roomItems = new Map();
    // message id -> {sender, text} of already seen messages, used to show
    // the thread root a reply answers to (the backend flattens replies).
    const seenMessages = new Map();

    function hiddenLabel(text) {
        const label = document.createElement("span");
        label.className = "chat-visually-hidden";
        label.textContent = text;
        return label;
    }

    function showUnread(entry) {
        entry.badge.replaceChildren(hiddenLabel(", "), String(entry.unread), hiddenLabel(" new"));
        entry.badge.hidden = false;
    }

    function formatTimestamp(iso) {
        const time = new Date(iso);
        const pad = (n) => ("0" + n).slice(-2);
        const hm = pad(time.getHours()) + ":" + pad(time.getMinutes());
        if (time.toDateString() === new Date().toDateString()) return hm;
        return time.getFullYear() + "-" + pad(time.getMonth() + 1) + "-" + pad(time.getDate()) + ", " + hm;
    }

    // Room names are "<instance slug>-<exercise slug>"; the exercise part
    // is shown with its content name when available.
    function roomLabel(room) {
        const exercise = room.startsWith(instanceSlug + "-")
            ? room.slice(instanceSlug.length + 1)
            : room;
        return exerciseTitles[exercise] || exercise;
    }

    function roomUrl(room) {
    const exercise = room.startsWith(instanceSlug + "-")
        ? room.slice(instanceSlug.length + 1)
        : room;

    return Object.hasOwn(exerciseUrls, exercise)
        ? exerciseUrls[exercise]
        : null;
    }


    function isNearBottom() {
        return feed.scrollHeight - feed.scrollTop - feed.clientHeight <= SCROLL_SNAP_THRESHOLD_PX;
    }

    function getRoomItem(room) {
        if (!roomItems.has(room)) {
            const item = document.createElement("button");
            item.type = "button";
            item.className = "teacher-room-item";
            item.dataset.room = room;
            item.textContent = roomLabel(room);

            const badge = document.createElement("span");
            badge.className = "teacher-room-unread";
            badge.hidden = true;
            item.append(badge);

            item.addEventListener("click", () => selectRoom(room));
            const listItem = document.createElement("li");
            listItem.append(item);
            roomList.append(listItem);
            roomItems.set(room, { item, badge, unread: 0 });
        }
        return roomItems.get(room);
    }

    async function selectRoom(room) {
        selectedRoom = room;
        for (const [name, entry] of roomItems) {
            entry.item.classList.toggle("active", name === room);
            if (name === room) {
                entry.item.setAttribute("aria-current", "true");
                entry.unread = 0;
                entry.badge.hidden = true;
            } else {
                entry.item.removeAttribute("aria-current");
            }
        }
        if (room === ALL_ROOMS) {
            title.textContent = "All rooms";
        } else {
            title.textContent = roomLabel(room);
        }
        applyRoomFilter();
        clearReply();
    }

    function updateComposer() {
        const target = editTarget || replyTarget;
        const room = target ? target.room : selectedRoom !== ALL_ROOMS;
        const online = activeSocket !== null && activeSocket.readyState === WebSocket.OPEN;
        input.disabled = sendButton.disabled = !room || !online;
        replyBar.hidden = !target;
        if (editTarget) {
            replyBarText.textContent = "Editing Teacher message";
        } else if (replyTarget) {
            replyBarText.textContent = "Replying to " + replyTarget.sender + ": " + replyTarget.text;
        }
    }

    function updateLengthStatus() {
        const length = [...input.value.trim()].length;
        lengthStatus.classList.toggle("error", length > MAX_MESSAGE_LENGTH);
        if (length > MAX_MESSAGE_LENGTH) {
            lengthStatus.textContent = "Message is too long (" + length + "/" + MAX_MESSAGE_LENGTH + " characters).";
        } else if (length >= LENGTH_WARNING_AT) {
            lengthStatus.textContent = length + "/" + MAX_MESSAGE_LENGTH + " characters";
        } else {
            lengthStatus.textContent = "";
        }
        lengthStatus.hidden = !lengthStatus.textContent;
        return length <= MAX_MESSAGE_LENGTH;
    }

    function startReply(data) {
        editTarget = null;
        replyTarget = { ...data, text: seenMessages.get(data.id).text };
        updateComposer();
        input.focus();
    }

    function startEdit(id) {
        const entry = seenMessages.get(id);
        replyTarget = null;
        editTarget = { id, room: entry.room };
        updateComposer();
        input.value = entry.text;
        updateLengthStatus();
        input.focus();
    }

    function deleteMessage(id) {
        if (activeSocket && activeSocket.readyState === WebSocket.OPEN && confirm("Delete this message?")) {
            activeSocket.send(JSON.stringify({ action: "delete", id }));
        }
    }

    function clearReply() {
        replyTarget = null;
        editTarget = null;
        updateComposer();
    }

    function excerpt(text) {
        return text.length > 60 ? text.slice(0, 60) + "…" : text;
    }

    function showChange(entry, data) {
        entry.text = data.deleted ? "Message deleted" : data.text;
        entry.line.querySelector(".chat-message-text").textContent = entry.text;
        feed.querySelectorAll(`[data-root="${data.id}"]`).forEach((context) => {
            context.textContent = "↩ in reply to " + data.sender + ": " + excerpt(entry.text);
        });
        entry.line.classList.toggle("deleted", data.deleted);
        entry.line.classList.toggle("edited", data.edited && !data.deleted);
        if (data.deleted) {
            entry.line.querySelectorAll("button").forEach((button) => button.remove());
            if ([editTarget, replyTarget].some((target) => target && target.id === data.id)) clearReply();
        }
    }

    function send() {
        const text = input.value.trim();
        if (!text || input.disabled) return;
        if (!updateLengthStatus()) {
            input.focus();
            return;
        }
        activeSocket.send(JSON.stringify(editTarget ? {
            action: "edit",
            id: editTarget.id,
            text
        } : {
            room: replyTarget ? replyTarget.room : selectedRoom,
            text,
            parent: replyTarget ? replyTarget.id : null
        }));
        input.value = "";
        updateLengthStatus();
        clearReply();
    }

    function applyRoomFilter() {
        for (const line of feed.querySelectorAll(".chat-message")) {
            line.hidden = selectedRoom !== ALL_ROOMS && line.dataset.room !== selectedRoom;
        }
    }

    function clearFeedNotice() {
        const notice = feed.querySelector(".chat-widget-notice");
        if (notice) notice.remove();
    }

    function addMessage(data) {
        if (seenMessages.has(data.id)) {
            showChange(seenMessages.get(data.id), data);
            return;
        }
        clearFeedNotice();
        const entry = getRoomItem(data.room);
        const wasNearBottom = isNearBottom();

        const line = document.createElement("div");
        line.className = "chat-message";
        line.dataset.room = data.room;
        if (data.parent) line.classList.add("reply");
        if (data.sender === "Teacher") line.classList.add("teacher");

        const name = document.createElement("strong");
        name.textContent = data.sender;
        if (studentNames[data.sender]) {
            const realName = document.createElement("span");
            realName.className = "teacher-message-student";
            realName.append(hiddenLabel(", user "), studentNames[data.sender]);
            name.append(realName);
        }
        const time = document.createElement("span");
        time.className = "chat-message-time";
        time.append(hiddenLabel(", sent "), formatTimestamp(data.time));
        const roomTag = document.createElement("div");
        roomTag.className = "teacher-message-room";

        const courseTag = document.createElement("div");
        courseTag.className = "teacher-message-course";
        courseTag.append(hiddenLabel("Course: "), `${courseName} / ${instanceName}`);

        const url = roomUrl(data.room);
        const roomLink = document.createElement(url ? "a" : "span");
        roomLink.className = "teacher-message-room-link";
        roomLink.append(hiddenLabel("Room: "), roomLabel(data.room));

        if (url) {
            roomLink.href = url;
            roomLink.target = "_blank";
            roomLink.rel = "noopener noreferrer";
        }

        roomTag.append(courseTag, roomLink);
        const text = document.createElement("div");
        text.className = "chat-message-text";
        text.textContent = data.text;

        if (data.parent) {
            const rootMessage = seenMessages.get(data.parent);
            if (rootMessage) {
                const context = document.createElement("div");
                context.className = "chat-message-reply-context";
                context.dataset.root = data.parent;
                const excerpt = rootMessage.text.length > 60
                    ? rootMessage.text.slice(0, 60) + "…"
                    : rootMessage.text;
                context.textContent = "↩ in reply to " + rootMessage.sender + ": " + excerpt;
                line.append(context);
            }
        }

        line.append(name, time, roomTag, text);
        const replyButton = document.createElement("button");
        replyButton.type = "button";
        replyButton.className = "chat-message-reply-button";
        replyButton.textContent = "↩ Reply";
        replyButton.addEventListener("click", () => startReply(data));
        line.append(replyButton);
        if (data.sender === "Teacher") {
            const editButton = document.createElement("button");
            editButton.type = "button";
            editButton.className = "chat-message-reply-button";
            editButton.textContent = "Edit";
            editButton.addEventListener("click", () => startEdit(data.id));
            line.append(editButton);
        }
        const deleteButton = document.createElement("button");
        deleteButton.type = "button";
        deleteButton.className = "chat-message-reply-button chat-message-delete-button";
        deleteButton.textContent = "Delete";
        deleteButton.addEventListener("click", () => deleteMessage(data.id));
        line.append(deleteButton);
        line.hidden = selectedRoom !== ALL_ROOMS && data.room !== selectedRoom;
        const threadRoot = seenMessages.get(data.parent);
        if (threadRoot) {
            (threadRoot.last || threadRoot.line).after(line);
            threadRoot.last = line;
        } else {
            feed.append(line);
        }
        seenMessages.set(data.id, { sender: data.sender, text: data.text, line, room: data.room });
        showChange(seenMessages.get(data.id), data);

        if (!line.hidden && wasNearBottom) {
            feed.scrollTop = feed.scrollHeight;
        } else if (line.hidden) {
            entry.unread += 1;
            showUnread(entry);
        }
    }

    async function fetchTicket() {
        const response = await fetch(ticketUrl, {
            credentials: "same-origin",
            cache: "no-store"
        });
        if (!response.ok) {
            throw new Error("Chat authentication failed");
        }
        const data = await response.json();
        chatUrl = data.url;
        if (!data.ticket) {
            throw new Error("Missing chat ticket");
        }
        return data.ticket;
    }

    function showDisconnected() {
        clearFeedNotice();
        const notice = document.createElement("p");
        notice.className = "chat-widget-notice";
        notice.textContent = "Chat feed is offline.";
        const reconnect = document.createElement("button");
        reconnect.type = "button";
        reconnect.textContent = "Reconnect";
        reconnect.className = "chat-widget-send-button";
        reconnect.addEventListener("click", connect);
        notice.append(document.createElement("br"), reconnect);
        feed.append(notice);
    }

    async function connect() {
        let ticket;
        try {
            ticket = await fetchTicket();
        } catch (error) {
            showDisconnected();
            return;
        }

        const protocol = location.protocol === "https:" ? "wss" : "ws";
        const socket = new WebSocket(
            `${chatUrl || `${protocol}://${location.hostname}:${CHAT_PORT}`}/ws/teachers/?ticket=${encodeURIComponent(ticket)}`
        );
        activeSocket = socket;
        socket.addEventListener("open", updateComposer);
        socket.addEventListener("close", updateComposer);

        socket.onopen = clearFeedNotice;
        socket.onmessage = (event) => addMessage(JSON.parse(event.data));
        socket.onclose = showDisconnected;
    }

    const courseSwitch = document.getElementById("teacher-course-switch");
    if (courseSwitch) {
        courseSwitch.addEventListener("submit", (event) => {
            event.preventDefault();
            const target = document.getElementById("teacher-course-select").value;
            if (target !== location.pathname) location.assign(target);
        });
    }

    sendButton.addEventListener("click", send);
    input.addEventListener("input", updateLengthStatus);
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") send();
    });
    replyCancel.addEventListener("click", clearReply);

    for (const item of roomList.querySelectorAll(".teacher-room-item")) {
        const badge = document.createElement("span");
        badge.className = "teacher-room-unread";
        badge.hidden = true;
        item.append(badge);
        item.addEventListener("click", () => selectRoom(item.dataset.room));
        roomItems.set(item.dataset.room, {
            item,
            badge,
            unread: 0
        });
    }

    connect();
})();