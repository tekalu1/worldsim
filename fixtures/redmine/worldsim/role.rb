# 権限の変更: プロジェクトでの役割を足す・外す。
#   rails runner role.rb add|remove <メールアドレス> <役割の名前>
action, mail, role_name = ARGV
user = User.find_by_mail(mail) or abort("利用者がいない: #{mail}")
role = Role.find_by!(name: role_name)
member = Member.find_by!(project: Project.find_by!(identifier: "office"), principal: user)
case action
when "add" then member.role_ids = (member.role_ids + [role.id]).uniq
when "remove" then member.role_ids = member.role_ids - [role.id]
else abort("add か remove: #{action}")
end
member.save!
puts "#{user.login}: #{member.roles.reload.map(&:name).join(', ')}"
