(() => {
    const CHAT_PORT = 8001;
    // Pseudonymous ID assigned to us by the ticket endpoint, used to
    // highlight our own messages.
    let ownSender = null;
    const protocol = location.protocol === "https:" ? "wss" : "ws";


    // Timestamp format follows the rest of Lovelace ("Y-m-d, H:i"), with
    // the date omitted for messages sent today.
    function formatTimestamp(iso) {
        const time = new Date(iso);
        const pad = (n) => ("0" + n).slice(-2);
        const hm = pad(time.getHours()) + ":" + pad(time.getMinutes());
        if (time.toDateString() === new Date().toDateString()) return hm;
        return time.getFullYear() + "-" + pad(time.getMonth() + 1) + "-" + pad(time.getDate()) + ", " + hm;
    }

    function addNotice(container, text) {
        const notice = document.createElement("p");
        notice.className = "chat-widget-notice";
        notice.textContent = text;
        container.append(notice);
    }

    // A message triggers auto-scroll only when the reader is already at the
    // end of the feed; otherwise the reader position is kept and a
    // "new messages" indicator is shown instead (see setupChat).
    const SCROLL_SNAP_THRESHOLD_PX = 40;
    // Event name for "message arrived while the reader was not at the end
    // of the feed", listened to by the unread indicator in setupChat.
    const UNREAD_EVENT = "chat:unread";
    // Event name for "user pressed Reply on a message", carrying the
    // {id, sender, text} of the target message as event.detail.
    const REPLY_EVENT = "chat:reply";
    const EDIT_EVENT = "chat:edit";
    const DELETE_EVENT = "chat:delete";

    function showChange(entry, message) {
        const text = message.deleted ? "Message deleted" : message.text;
        entry.message = { ...message, text };
        entry.line.querySelector(".chat-message-text").textContent = text;
        entry.line.classList.toggle("deleted", message.deleted);
        entry.line.classList.toggle("edited", message.edited && !message.deleted);
        if (message.deleted) {
            entry.line.querySelectorAll("button").forEach((button) => button.remove());
        }
        entry.line.parentElement.querySelectorAll(`[data-root="${message.id}"]`).forEach((context) => {
            context.textContent = "↩ in reply to " + message.sender + ": " + (text.length > 60 ? text.slice(0, 60) + "…" : text);
        });
    }

    function isNearBottom(container) {
        return container.scrollHeight - container.scrollTop - container.clientHeight
            <= SCROLL_SNAP_THRESHOLD_PX;
    }

    // Per feed: message id -> {message, line}. Used to show, on replies,
    // the thread root they answer to. Keys kept only while the feed lives.
    const threadIndexes = new WeakMap();

    function getThreadIndex(container) {
        if (!threadIndexes.has(container)) {
            threadIndexes.set(container, new Map());
        }
        return threadIndexes.get(container);
    }

    function addMessage(widget, message) {
        const container = widget.querySelector("#chat-messages-container");
        if (!container.dataset.started) {
            container.innerHTML = "";
            threadIndexes.delete(container);
            container.dataset.started = "true";
        }
        const threadIndex = getThreadIndex(container);
        if (threadIndex.has(message.id)) {
            showChange(threadIndex.get(message.id), message);
            return;
        }
        const wasNearBottom = isNearBottom(container);
        const line = document.createElement("div");
        line.className = "chat-message";
        line.dataset.id = message.id;
        if (message.parent) {
            line.classList.add("reply");
        }
        if (ownSender && message.sender === ownSender) {
            line.classList.add("own");
        }
        if (message.sender === "Teacher") {
            line.classList.add("teacher");
        }
        const name = document.createElement("strong");
        name.textContent = message.sender;
        const time = document.createElement("span");
        time.className = "chat-message-time";
        time.textContent = formatTimestamp(message.time);
        const text = document.createElement("div");
        text.className = "chat-message-text";
        text.textContent = message.text;

        // The backend flattens replies to the thread root, so parent is
        // always the root id. Show what the root says, if we have it.
        if (message.parent) {
            const root = threadIndex.get(message.parent);
            if (root) {
                const context = document.createElement("div");
                context.className = "chat-message-reply-context";
                context.dataset.root = message.parent;
                const excerpt = root.message.text.length > 60
                    ? root.message.text.slice(0, 60) + "…"
                    : root.message.text;
                context.textContent = "↩ in reply to " + root.message.sender + ": " + excerpt;
                context.title = "Show the original message";
                context.addEventListener("click", () => {
                    root.line.scrollIntoView({ behavior: "smooth", block: "center" });
                    root.line.classList.remove("highlight-root");
                    // Re-trigger the highlight animation.
                    void root.line.offsetWidth; // eslint-disable-line no-void
                    root.line.classList.add("highlight-root");
                });
                line.append(context);
            }
        }

        const replyButton = document.createElement("button");
        replyButton.type = "button";
        replyButton.className = "chat-message-reply-button";
        replyButton.textContent = "↩ Reply";
        replyButton.addEventListener("click", () => {
            widget.dispatchEvent(new CustomEvent(REPLY_EVENT, {
                detail: threadIndex.get(message.id).message
            }));
        });
        line.append(name, time, text, replyButton);
        if (line.classList.contains("own")) {
            for (const [label, eventName] of [["Edit", EDIT_EVENT], ["Delete", DELETE_EVENT]]) {
                const actionButton = document.createElement("button");
                actionButton.type = "button";
                actionButton.className = "chat-message-reply-button";
                actionButton.textContent = label;
                actionButton.addEventListener("click", () => {
                    widget.dispatchEvent(new CustomEvent(eventName, {
                        detail: threadIndex.get(message.id).message
                    }));
                });
                line.append(actionButton);
            }
        }
        const threadRoot = threadIndex.get(message.parent);
        if (threadRoot) {
            (threadRoot.last || threadRoot.line).after(line);
            threadRoot.last = line;
        } else {
            container.append(line);
        }
        threadIndex.set(message.id, { message, line });
        showChange(threadIndex.get(message.id), message);
        if (wasNearBottom) {
            container.scrollTop = container.scrollHeight;
        } else {
            container.dispatchEvent(new Event(UNREAD_EVENT));
        }
    }

    async function setupChat(widget) {
        widget.dataset.ready = "true";
        const container = widget.querySelector("#chat-messages-container");
        const input = widget.querySelector("#chat-input-field");
        const button = widget.querySelector("#chat-send-button");
        const room = encodeURIComponent(widget.dataset.room);
        const ticketUrl = widget.dataset.ticketUrl;

        // "New messages" indicator: shown when messages arrive while the
        // reader is away from the end of the feed.
        let unreadMessages = 0;
        const newMessagesBadge = document.createElement("button");
        newMessagesBadge.type = "button";
        newMessagesBadge.className = "chat-widget-new-messages";
        newMessagesBadge.hidden = true;
        widget.append(newMessagesBadge);

        const clearUnread = () => {
            unreadMessages = 0;
            newMessagesBadge.hidden = true;
        };

        newMessagesBadge.addEventListener("click", () => {
            clearUnread();
            container.scrollTop = container.scrollHeight;
        });

        container.addEventListener("scroll", () => {
            if (isNearBottom(container)) clearUnread();
        });

        container.addEventListener(UNREAD_EVENT, () => {
            unreadMessages += 1;
            newMessagesBadge.textContent = "↓ " + unreadMessages + " new message" + (unreadMessages > 1 ? "s" : "");
            newMessagesBadge.hidden = false;
        });

        let ticket;
        let chatUrl;
        ownSender = null;

        // Reply state: which message the next send will answer to.
        let replyParentId = null;
        let editId = null;
        const replyBar = document.createElement("div");
        replyBar.className = "chat-widget-reply-bar";
        replyBar.hidden = true;
        const replyBarText = document.createElement("span");
        const replyCancelButton = document.createElement("button");
        replyCancelButton.type = "button";
        replyCancelButton.className = "chat-widget-reply-cancel";
        replyCancelButton.textContent = "×";
        replyCancelButton.title = "Cancel reply";
        replyBar.append(replyBarText, replyCancelButton);
        // Placed just above the input row, outside it.
        input.parentElement.parentElement.insertBefore(replyBar, input.parentElement);

        const clearReply = () => {
            replyParentId = null;
            editId = null;
            replyBar.hidden = true;
        };

        replyCancelButton.addEventListener("click", clearReply);

        widget.addEventListener(REPLY_EVENT, (event) => {
            replyParentId = event.detail.id;
            editId = null;
            const excerpt = event.detail.text.length > 60
                ? event.detail.text.slice(0, 60) + "…"
                : event.detail.text;
            replyBarText.textContent = "Replying to " + event.detail.sender + ": " + excerpt;
            replyBar.hidden = false;
            input.focus();
        });

        try {
            const response = await fetch(ticketUrl, {
                credentials: "same-origin",
                cache: "no-store"
            });

            if (!response.ok) {
                throw new Error("Chat authentication failed");
            }

            const data = await response.json();
            ticket = data.ticket;
            ownSender = data.sender || null;
            chatUrl = data.url;

            if (!ticket) {
                throw new Error("Missing chat ticket");
            }
        } catch (error) {
            addNotice(container, "Unable to authenticate chat connection.");
            return;
        }

        const socket = new WebSocket(
            `${chatUrl || `${protocol}://${location.hostname}:${CHAT_PORT}`}/ws/chat/${room}/?ticket=${encodeURIComponent(ticket)}`
        );

        socket.onmessage = (event) => addMessage(widget, JSON.parse(event.data));
        socket.onclose = () => addNotice(container, "Chat is offline. Reload the page to try again.");

        const send = () => {
            const text = input.value.trim();
            if (!text || socket.readyState !== WebSocket.OPEN) return;
            const payload = { text };
            if (replyParentId !== null) {
                payload.parent = replyParentId;
            }
            if (editId !== null) {
                payload.action = "edit";
                payload.id = editId;
            }
            socket.send(JSON.stringify(payload));
            clearReply();
            input.value = "";
        };
        button.addEventListener("click", send);
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") send();
        });

        widget.addEventListener(EDIT_EVENT, (event) => {
            replyParentId = null;
            editId = event.detail.id;
            replyBarText.textContent = "Editing your message";
            replyBar.hidden = false;
            input.value = event.detail.text;
            input.focus();
        });

        widget.addEventListener(DELETE_EVENT, (event) => {
            if (socket.readyState === WebSocket.OPEN && confirm("Delete this message?")) {
                socket.send(JSON.stringify({ action: "delete", id: event.detail.id }));
            }
        });
    }

    function findWidgets() {
        document.querySelectorAll("#custom-chat-widget[data-room]:not([data-ready])").forEach(setupChat);
    }

    function start() {
        findWidgets();
        new MutationObserver(findWidgets).observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start);
    } else {
        start();
    }
})();