// Teacher chat dashboard: connects to the chat backend's teacher feed
// (ws/teachers/) with a one-use ticket and renders all room traffic of
// the course instance, grouped by room, without replying.
(() => {
    // Keep in sync with chat.js CHAT_PORT until this becomes a setting.
    const CHAT_PORT = 8001;
    const SCROLL_SNAP_THRESHOLD_PX = 40;
    const ALL_ROOMS = "-";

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

    let selectedRoom = ALL_ROOMS;
    // room name -> { item, unread }
    const roomItems = new Map();
    // message id -> {sender, text} of already seen messages, used to show
    // the thread root a reply answers to (the backend flattens replies).
    const seenMessages = new Map();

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
            roomList.append(item);
            roomItems.set(room, { item, badge, unread: 0 });
        }
        return roomItems.get(room);
    }

    async function selectRoom(room) {
        selectedRoom = room;
        for (const [name, entry] of roomItems) {
            entry.item.classList.toggle("active", name === room);
            if (name === room) {
                entry.unread = 0;
                entry.badge.hidden = true;
            }
        }
        if (room === ALL_ROOMS) {
            title.textContent = "All rooms";
        } else {
            title.textContent = roomLabel(room);
        }
        applyRoomFilter();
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
        clearFeedNotice();
        const entry = getRoomItem(data.room);
        const wasNearBottom = isNearBottom();

        const line = document.createElement("div");
        line.className = "chat-message";
        line.dataset.room = data.room;
        if (data.parent) line.classList.add("reply");

        const name = document.createElement("strong");
        name.textContent = data.sender;
        const time = document.createElement("span");
        time.className = "chat-message-time";
        time.textContent = formatTimestamp(data.time);
        const roomTag = document.createElement("span");
        roomTag.className = "teacher-message-room";
        roomTag.textContent = roomLabel(data.room);
        const text = document.createElement("div");
        text.textContent = data.text;

        if (data.parent) {
            const rootMessage = seenMessages.get(data.parent);
            if (rootMessage) {
                const context = document.createElement("div");
                context.className = "chat-message-reply-context";
                const excerpt = rootMessage.text.length > 60
                    ? rootMessage.text.slice(0, 60) + "…"
                    : rootMessage.text;
                context.textContent = "↩ in reply to " + rootMessage.sender + ": " + excerpt;
                line.append(context);
            }
        }

        line.append(name, time, roomTag, text);
        line.hidden = selectedRoom !== ALL_ROOMS && data.room !== selectedRoom;
        feed.append(line);
        seenMessages.set(data.id, { sender: data.sender, text: data.text });

        if (!line.hidden && wasNearBottom) {
            feed.scrollTop = feed.scrollHeight;
        } else if (line.hidden) {
            entry.unread += 1;
            entry.badge.textContent = String(entry.unread);
            entry.badge.hidden = false;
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
            `${protocol}://${location.hostname}:${CHAT_PORT}/ws/teachers/?ticket=${encodeURIComponent(ticket)}`
        );

        socket.onopen = clearFeedNotice;
        socket.onmessage = (event) => addMessage(JSON.parse(event.data));
        socket.onclose = showDisconnected;
    }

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
