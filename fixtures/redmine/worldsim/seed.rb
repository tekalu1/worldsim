# 始める前の準備: 設定・利用者・プロジェクト。`rails runner` で 1 回だけ流す。
Setting.host_name = "tracker:3000"
Setting.protocol = "http"
Setting.mail_from = "redmine@example.test"
Setting.default_language = "ja"
Setting.login_required = "1"
Setting.self_registration = "0"

admin = User.find_by_login("admin")
# 管理者は世界の中の誰も使わないので、毎回違う値にする（初期の admin / admin を残さない）
admin.password = admin.password_confirmation = SecureRandom.hex(16)
admin.must_change_passwd = false
admin.save!

def person(login, lastname, firstname, mail, password, notification)
  user = User.new(firstname: firstname, lastname: lastname, language: "ja", mail_notification: notification)
  user.login = login
  user.password = user.password_confirmation = password
  user.mail = mail
  user.save!
  user
end

kato = person("kato", "加藤", "美咲", "kato@example.test", "kato-pass-2026", "only_my_events")
nakamura = person("nakamura", "中村", "健一", "nakamura@example.test", "nakamura-pass-2026", "all")

project = Project.create!(
  name: "社内の困りごと窓口", identifier: "office", is_public: false,
  trackers: Tracker.all, enabled_module_names: ["issue_tracking"]
)
Member.create!(project: project, principal: kato, roles: [Role.find_by!(name: "報告者")])
Member.create!(project: project, principal: nakamura, roles: [Role.find_by!(name: "管理者")])
puts "users=#{User.where(type: 'User').count} project=#{project.identifier}"
