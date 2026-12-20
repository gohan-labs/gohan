# Connect Google

Gohan can use Gmail, Google Calendar and Google Drive. All three are optional, and you can connect only the ones you want.

To connect, you create your own OAuth client: a small file that identifies *your* copy of Gohan to Google. This project does not offer a shared client, so your Google data never passes through us. What Gohan reads to answer you is still sent to Anthropic (see [privacy.md](privacy.md)). Plan about 15 minutes.

Google changes its console from time to time. These steps were checked against Google's documentation in December 2026. If a name differs, look for the closest match.

## 1. Create a Google Cloud project

1. Open the [Google Cloud console](https://console.cloud.google.com/) and sign in with the Google account you want to connect. With a work or school account, your administrator may block this.
2. In the project menu at the top, create a new project, for example "My Gohan", and select it. Use a project of its own for Gohan.

## 2. Turn on the APIs

In **APIs & Services > Library**, enable the APIs for what you want to connect:

| In Gohan | Enable |
|---|---|
| Gmail | Gmail API |
| 日历 (Calendar) | Google Calendar API |
| 云端硬盘 (Drive) | Google Drive API and Google Sheets API |

## 3. Describe the app

1. Open **Google Auth platform > Branding** and click **Get started**.
2. Enter an app name, for example "My Gohan", and your email address.
3. For the audience, choose **External**.
4. Enter your email address as contact, accept the policy and create it.
5. Open **Audience**. Leave the publishing status at **Testing**. Under **Test users**, click **Add users** and add the Google account you want to connect.

Google also offers a **Personal** type, for an app that only its creator uses. According to Google, it has no 7-day limit (see below). It has to be chosen when the app is first set up and can't be changed later. We have not tested Gohan with it.

## 4. Add the permissions

In **Data Access**, click **Add or remove scopes** and add only the ones for the services you want:

| Service | Scope | What it lets Gohan do |
|---|---|---|
| Gmail | `https://www.googleapis.com/auth/gmail.readonly` | Search and read your mail |
| Gmail | `https://www.googleapis.com/auth/gmail.send` | Send mail as you, after you click the card |
| Calendar | `https://www.googleapis.com/auth/calendar.events.owned` | See and change events on calendars you own. Gohan asks before creating an event; for events without guests you can turn that question off |
| Drive | `https://www.googleapis.com/auth/drive.readonly` | Search and read every file your account can see, including shared drives |
| Drive | `https://www.googleapis.com/auth/drive.file` | Create and update the files Gohan exports |

Gohan also asks for `openid` and `email`, to show which account is connected. Google classes reading mail and reading Drive as restricted permissions: they give wide access, so connect them only if you need them.

## 5. Create the client file

1. Open **Google Auth platform > Clients** and click **Create client**.
2. For the application type, choose **Desktop app**. "Web application" does not work with Gohan.
3. Give it a name and click **Create**.
4. Download the JSON file straight away. Google shows the full client secret only once; if you lose it, create a new client.

Keep this file private. Don't post it in an issue or add it to a repository.

## 6. Connect in Gohan

1. In Gohan, open 设置 (Settings) and go to 连接的服务 (Connected services).
2. In the Google card, choose the JSON file and click 保存 (Save).
3. Tick Gmail, 日历 (Calendar) or 云端硬盘 (Drive), and click 连接 Google (Connect Google).
4. Your browser opens Google's page. Choose the account you added as a test user.
5. Google warns that it hasn't verified the app. That is expected, because it is your own app. Check that the name is the one you chose, then continue.
6. Tick the permissions you want to give, and finish within 3 minutes.

If you leave a permission unticked, only that function stays off. Gohan keeps the Google token in your macOS Keychain, and the client file in `data/google/` on your Mac.

From a terminal, once the client file is saved:

```sh
npm run google -- --link --items gmail,calendar,drive   # list only what you want
npm run google -- --status
```

## The 7-day limit

While your app's status is **Testing**, Google ends the permission 7 days after you gave it. Then mail, calendar and Drive stop working until you click 重新连接 (Reconnect) in the Google card. Gohan shows a reminder from the day before. Reconnecting asks only for the permissions you already had.

Publishing the app (**Audience > Publish app**) removes the 7-day limit, according to Google. An app that Google hasn't verified then still shows the warning, and is limited to 100 users over its lifetime. We have not tested this with Gohan.

Gohan always counts 7 days from the last connection. If your permission lasts longer, the card may say 可能已过期 (may have expired) while it still works.

## Disconnect

- **One service**: untick it in the Google card and click 更新授权 (Update permissions). Google can only cancel everything at once, so Gohan disconnects all and then asks you to reconnect the rest.
- **Everything**: untick all of them, or run `npm run google -- --unlink`.

You can check or remove access at any time at <https://myaccount.google.com/connections>. Delete the Google Cloud project if you no longer need it.

## If something goes wrong

| Message or problem | Cause |
|---|---|
| "Access blocked" or `access_denied` | The account isn't in the list of test users, or an administrator blocks the app |
| Gohan rejects the file | It isn't a **Desktop app** client. Create a new one |
| Connected, but mail, calendar or Drive gives an error | The API from step 2 isn't enabled in this project. It can take a few minutes to start working |
| 没有勾选 (not ticked) | A permission was left unticked on Google's page. In the card, remove that service and add it again |
| It stopped working after a week | The 7-day limit. Click 重新连接 (Reconnect) |

What Gohan does with Google data is described in [privacy.md](privacy.md).
