# Otherwell Studio on your Mac: a plain-English guide

## What this is

Otherwell Studio is a private app that lives on your Mac. It opens in your web browser (Safari or Chrome), so it looks like a website, but it isn't on the internet:

- There's no web address, no domain to buy, and no monthly fee.
- No other computer or phone can open it, even on your Wi-Fi.
- Nothing you type into it leaves your Mac.

You don't need to install anything else. Everything the app needs is inside it.

---

## 1. Get it onto your Mac and into your Dock (one time, about 5 minutes)

1. **Download** **"Otherwell Studio for Mac.zip"** (about 85 MB). It usually lands in your **Downloads** folder.
2. **Double-click the zip.** You get a folder called **Otherwell Studio** containing:

   | Item | What it is |
   |---|---|
   | **Otherwell Studio** (green icon) | The app itself. |
   | **Restore a backup** | Only for emergencies. See section 5. |
   | **START HERE.txt** | A short version of this guide. |

3. **Drag the green Otherwell Studio app into Applications.** In Finder, Applications is in the sidebar on the left.
4. **Open it once from Applications** by double-clicking it.

   The first time, your Mac may say it *"can't be opened"* or that *"Apple could not verify"* it. Apple says this about every app that doesn't come from the App Store. To allow it once:
   1. Click **Done** (or **OK**).
   2. Open **Apple menu  → System Settings → Privacy & Security**.
   3. Scroll down and click **Open Anyway** next to Otherwell Studio.
   4. Enter your Mac password or use Touch ID, then click **Open**.

5. **Put it in your Dock.** Drag the Otherwell Studio icon from Applications down onto the Dock, the bar at the bottom of your screen. Or, while it's open, right-click its Dock icon → **Options** → **Keep in Dock**.

Keep the **Restore a backup** file somewhere you can find it, such as your Documents folder.

---

## 2. Open it

**Click Otherwell Studio in your Dock.**
- After a few seconds, it opens in its own browser window. If you use Google Chrome, it opens as a clean app window; otherwise it opens in your usual browser.
- Clicking the Dock icon again while it's running just brings the window back.

---

## 3. Close it

Click **Quit Otherwell Studio** at the bottom left of the app. Everything is saved as you go.

If you only close the browser window, the app keeps running quietly in the background, which is harmless. Click the Dock icon to bring it back. Shutting down or restarting your Mac also closes it safely.

---

## 4. Where your information is stored

Everything stays on this Mac, in two places:

| What | Where |
|---|---|
| **Your records** (clients, estimates, invoices, receipts, everything) | your home folder → **Library** → **Application Support** → **Otherwell Studio** |
| **Your backups** | **Documents** → **Otherwell Studio Backups** |

You never need to open the records folder. It's listed here so you know where your information is kept.

Your records are kept **separately from the app folder**. If you delete or replace the app folder, your records are untouched.

To see the hidden Library folder: in Finder, hold the **Option** key and click the **Go** menu, then **Library**.

---

## 5. Backups

**Automatic backups:**
- **Every time you open the app**, it first saves a complete copy of your records to **Documents → Otherwell Studio Backups**.
- The files are named by date and time, for example *Otherwell backup 2026-12-17_09-30-00.zip*.
- The **newest 30** are kept and older ones are removed automatically.

**Get a copy off the Mac. Please do one of these**, because a backup on the same Mac doesn't help if the Mac is lost or broken:
- **Time Machine:** plug in an external drive, then open System Settings → General → Time Machine, and add the drive.
- **iCloud Drive:** System Settings → your name → iCloud → iCloud Drive → turn on **Desktop & Documents Folders**. Your backups then copy to iCloud automatically.

**To go back to an earlier backup** (if something went wrong):
1. Click **Quit Otherwell Studio** in the app.
2. Double-click **Restore a backup**.
3. Pick the backup you want (they're named by date and time).
4. Type **yes** and press Return.
5. Open the app as usual.

Your information from just before the restore isn't deleted. It's kept in **Documents → Otherwell Studio Backups**, in a folder named *"Data before restore …"*.

---

## 6. First things to do in the app

1. **Settings:**
   - Check the rate card and your tax settings. The starting rates are placeholders.
   - Set **Billing** defaults: payment terms and invoice notes.
2. **Team & Contractors:** the app starts with you as the owner. Check your cost per hour; the placeholder is $95. Costs only affect your private profit figures, never client prices.
3. **Clients → New client**, then **Projects → New project**, then **New proposal**.

The app is for you, the owner. Contractor and staff roles are for the online version (see section 8).

### Sales tax by ZIP code (twice a year: January and July)

Sales-tax rates change, mostly on January 1 and July 1. The app keeps a rate for every ZIP code in the states you work in, and it reminds you when they're out of date.

**When you start a project:** type the **Site ZIP code** (the address where the work is). You can also add or change it later on the project page.

**Getting the rates (the first time, and each January and July):**
1. When rates are due, a yellow **Sales tax update** bar appears on the Overview page. Click it, or go to **Settings → Sales tax by ZIP code**. It lists the states you need.
2. In Safari or Chrome, search for **Avalara free sales tax rate tables**. Open Avalara's page.
3. Choose a state and download its file. It's free; Avalara may ask for your name and email the first time.
4. Repeat for each state the app listed. The files go to your **Downloads** folder and their names end in **.csv**. Don't open or change them.
5. In the app, under **Settings → Sales tax by ZIP code**, open **Import rate files**, click **Choose files**, and pick all the files. Hold **Command** to select more than one.
6. If any tax profiles are now behind, click **Apply new rates**.

**On a proposal:** under **Tax profile**, the app shows the rate for the project's ZIP code. Click **Use this ZIP's rate** to apply it. Proposals and invoices you've already issued keep the rate they were issued with.

**Good to know:**
- A few ZIP codes cross city or county lines, and the app warns you when that applies. For a big purchase, confirm the rate for the exact street address.
- Which items are taxable (design fees, furniture, installation) differs by state. Ask your accountant once per state.

### Deleting test or mistaken records

- **An estimate:**
  - Open it and click **Delete estimate** (next to "← Project").
  - Or open the project and click **Delete** beside the estimate.
- **A project:** open it and click **Delete project** at the top right.
- **A client:** go to **Clients** and click **Delete** on their row. A client can be deleted once it has no projects.
- **Everything at once:** if you've been testing, go to **Settings → Start fresh**, type **ERASE**, and click **Erase everything**. You get an empty studio. The backup made when you opened the app today can undo it.

**Some things are kept on purpose.** An issued proposal, an invoice, a payment, logged time or a purchase order is a financial record, so the app won't delete it. If you try to delete a project that has one, it offers to **cancel** the project instead:
- A cancelled project disappears from your Projects list. Tick **Show cancelled** to see it again.
- Nothing is lost, and **Reopen project** brings it back.

---

## 7. If something goes wrong

| What you see | What to do |
|---|---|
| The browser says *"can't connect"* or *"site can't be reached"* | The app isn't running. Click Otherwell Studio in your Dock. |
| A message says *another program is using port 8787* | Restart your Mac, then open the app again. |
| You click the Dock icon and nothing seems to happen | Wait 10 seconds. Then open your browser and type **localhost:8787** in the address bar. |
| A message says the app *didn't start* | Try again after a minute. If it keeps happening, send me the file **Otherwell Studio.log** from your Library → Logs folder. |
| A screen says *"Something went wrong"* | Click to another page and back. Nothing was changed. If it keeps happening, take a screenshot. |
| You think you deleted something important | Use **Restore a backup** (section 5). |

**Updating to a new version:**
1. Click **Quit Otherwell Studio** in the app.
2. Unzip the new download.
3. Drag the new **Otherwell Studio** app into Applications and choose **Replace**. Your Dock icon keeps working.

Your records and backups are kept elsewhere, so they stay.

---

## 8. What this version can't do (and options for later)

- **Only this Mac can use it.** Your team can't sign in from their own computers, and you can't open it from your phone.
- If you later want sign-in from anywhere, it can be moved online with a **free web address** (for example, *something.onrender.com*), so there's still no domain to buy. Your records can be carried over from a backup.
- **AI review** stays off in this version. The built-in checks still work.
- Don't upload patient or medical information. The app isn't designed to hold it.
