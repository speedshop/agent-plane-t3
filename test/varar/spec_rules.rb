# frozen_string_literal: true

module SpecRules
  VALID_STATUSES = %i[implemented todo someday].freeze
  VALID_TAGS = %i[t3_blocker every_harness].freeze

  Rule = Data.define(:id, :spec, :sentences, :status, :tags, :files, :note) do
    def initialize(id:, spec:, sentences:, status:, tags: [], files: [], note: nil)
      raise ArgumentError, "invalid status #{status.inspect} for #{id}" unless VALID_STATUSES.include?(status)
      invalid_tags = Array(tags) - VALID_TAGS
      raise ArgumentError, "invalid tags #{invalid_tags.inspect} for #{id}" unless invalid_tags.empty?
      super(id: id, spec: spec, sentences: Array(sentences), status: status, tags: Array(tags), files: Array(files), note: note)
    end
  end

  Alias = Data.define(:rule_id, :spec, :sentences) do
    def initialize(rule_id:, spec:, sentences:)
      super(rule_id: rule_id, spec: spec, sentences: Array(sentences))
    end
  end

  module_function

  def escape_cucumber(sentence)
    sentence.gsub(/([\\(){}\/])/, '\\\\\1')
  end

  def all_rules
    @all_rules ||= {}
  end

  def all_aliases
    @all_aliases ||= []
  end

  def register(rules)
    rules.each do |rule|
      raise ArgumentError, "duplicate rule id #{rule.id}" if all_rules.key?(rule.id)
      all_rules[rule.id] = rule
    end
    rules.each_with_object({}) { |rule, map| map[rule.id] = rule }.freeze
  end

  def alias_rule(rule_id, spec:, sentences:)
    entry = Alias.new(rule_id: rule_id, spec: spec, sentences: sentences)
    all_aliases << entry
    entry
  end

  def verify!(id)
    all_rules.fetch(id).status
  end
end
